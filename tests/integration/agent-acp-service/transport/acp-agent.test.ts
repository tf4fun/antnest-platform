import { sessionConfigurationView } from "../../../../services/agent-acp-service/test/support/fixtures.js";
import { v2Configuration } from "../../../../services/agent-acp-service/src/transport/acp/configuration.js";
import { describe, expect, it, vi } from "vitest";
import {
  withOutputHistory,
  type OutputApplication,
} from "../support/output-application.js";
import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createAcpV2Agent } from "../../../../services/agent-acp-service/src/transport/acp/v2/agent.js";
import { ERROR_METADATA } from "../../../../services/agent-acp-service/src/errors.gen.js";
import {
  RunRecoveryRequiredError,
  type AcpApplicationPort,
  type AcceptedAcpRun,
  type ExecuteRunResult,
  type SessionEvent,
} from "../../../../services/agent-acp-service/src/ports/acp-application.js";
import type { ConnectionBinding } from "../../../../services/agent-acp-service/src/domain/types.js";
import { DomainError } from "../../../../services/agent-acp-service/src/domain/errors.js";
import { ModelBudgetExceededError } from "../../../../services/agent-acp-service/src/domain/model-budget.js";

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function expectedCommonData(
  code: string,
  message: string,
  retryable: boolean,
  extra: Record<string, unknown> = {},
) {
  const publicCode = Object.hasOwn(ERROR_METADATA, code) ? code : "internal";
  const meta = ERROR_METADATA[publicCode];
  if (meta === undefined)
    throw new Error(`missing registry metadata ${publicCode}`);
  return {
    code: publicCode,
    category: meta.category,
    message,
    retryable,
    request_id: expect.stringMatching(SAFE_REQUEST_ID) as unknown,
    ...extra,
  };
}

const binding: ConnectionBinding = {
  connectionId: "connection-1",
  organizationId: "organization-1",
  principalId: "principal-1",
  agentId: "agent-1",
};

describe("ACP v2 agent mapping", () => {
  it("advertises the error capability without requiring Bridge negotiation", async () => {
    const agent = createAcpV2Agent({
      binding,
      application: createApplication({}),
      promptCapabilities: { image: false, embeddedContext: false },
    });
    await acp.client().connectWith(agent, async (context) => {
      const initialized = await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "error-contract", version: "1" },
      });
      expect(initialized._meta?.["antnest.dev/errors"]).toEqual({ version: 1 });
    });
  });

  it.each([
    {
      code: "agent_busy",
      numeric: -32030,
      retryable: true,
      delay: 1000,
      message: "Agent already has an active Run",
    },
    {
      code: "configuration_not_ready",
      numeric: -32032,
      retryable: true,
      delay: 1000,
      message: "Execution configuration is not ready",
    },
    {
      code: "runtime_barrier_required",
      numeric: -32036,
      retryable: true,
      delay: undefined,
      message: "Previous Runtime execution requires recovery before new work",
    },
    {
      code: "session_access_denied",
      numeric: -32011,
      retryable: false,
      delay: undefined,
      message: "Session access is not allowed",
    },
    {
      code: "connection_binding_stale",
      numeric: -32020,
      retryable: false,
      delay: undefined,
      message: "Agent request failed",
    },
    {
      code: null,
      numeric: -32020,
      retryable: false,
      delay: undefined,
      message: "Agent request failed",
    },
  ])(
    "maps $code admission from the catalog and keeps the connection usable",
    async ({ code, numeric, retryable, delay, message }) => {
      const failure =
        code === null
          ? new Error("PRIVATE_ADMISSION_DETAIL")
          : new DomainError(code, "PRIVATE_ADMISSION_DETAIL");
      const execute = vi.fn<OutputApplication["execute"]>();
      const application = createApplication({
        acceptPrompt: () => Promise.reject(failure),
        execute,
      });
      const agent = createAcpV2Agent({
        binding,
        application,
        promptCapabilities: { image: false, embeddedContext: false },
      });
      await acp.client().connectWith(agent, async (context) => {
        await context.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          info: { name: "error-contract", version: "1" },
        });
        const result: unknown = await context
          .request(acp.methods.agent.session.prompt, {
            sessionId: "session-1",
            prompt: [{ type: "text", text: "refused before acceptance" }],
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(result).toMatchObject({
          code: numeric,
          message,
          data: {
            code:
              code === null || code === "connection_binding_stale"
                ? "internal_error"
                : code,
            retryable,
            ...(delay === undefined ? {} : { retry_after_ms: delay }),
          },
        });
        const data = (result as { data: Record<string, unknown> }).data;
        const expectedKeys = [
          "category",
          "code",
          "message",
          "request_id",
          "retryable",
        ];
        if (delay !== undefined) expectedKeys.push("retry_after_ms");
        expect(Object.keys(data).sort()).toEqual(expectedKeys.sort());
        const expectedDataCode =
          code === null || code === "connection_binding_stale"
            ? "internal_error"
            : code;
        const expectedMeta = Object.hasOwn(ERROR_METADATA, expectedDataCode)
          ? ERROR_METADATA[expectedDataCode]
          : undefined;
        expect(expectedMeta).toBeDefined();
        expect(data.category).toBe(expectedMeta?.category);
        expect(data.message).toBe((result as { message: string }).message);
        expect(data.request_id).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
        expect(JSON.stringify(result)).not.toContain(
          "PRIVATE_ADMISSION_DETAIL",
        );
        await expect(
          context.request(acp.methods.agent.session.new, {
            cwd: "/workspace",
            mcpServers: [],
          }),
        ).resolves.toMatchObject({ sessionId: "session-1" });
        expect(execute).not.toHaveBeenCalled();
      });
    },
  );

  it("maps a typed budget admission refusal without accepting or closing the v2 connection", async () => {
    const budget = { scope: "run_cost" as const, limit: "10", used: "11" };
    const failure = new ModelBudgetExceededError(
      budget.scope,
      budget.limit,
      budget.used,
    );
    const execute = vi.fn<OutputApplication["execute"]>();
    const acceptPrompt = vi.fn<OutputApplication["acceptPrompt"]>(() =>
      Promise.reject(failure),
    );
    const agent = createAcpV2Agent({
      binding,
      application: createApplication({ acceptPrompt, execute }),
      promptCapabilities: { image: false, embeddedContext: false },
    });
    await acp.client().connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "budget-contract", version: "1" },
      });
      const result: unknown = await context
        .request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt: [{ type: "text", text: "refused before budget acceptance" }],
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(result).toMatchObject({ code: -32043 });
      expect((result as { data: unknown }).data).toEqual(
        expectedCommonData(
          "budget_exceeded",
          "Execution budget has been exceeded",
          false,
          {
            details: { budget },
          },
        ),
      );
      await expect(
        context.request(acp.methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        }),
      ).resolves.toMatchObject({ sessionId: "session-1" });
    });
    expect(acceptPrompt).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["acceptPrompt"] as const)(
    "returns a safe non-retryable database_error for uncertain %s persistence",
    async (stage) => {
      const cause = new Error("postgres://PRIVATE_DATABASE_FAILURE");
      const failure = new RunRecoveryRequiredError(
        "private persistence detail",
        cause,
      );
      const application = createApplication({
        [stage]: () => Promise.reject(failure),
      });
      const agent = createAcpV2Agent({
        binding,
        application,
        promptCapabilities: { image: false, embeddedContext: false },
      });
      await acp.client().connectWith(agent, async (context) => {
        await context.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          info: { name: "persistence-contract", version: "1" },
        });
        const result: unknown = await context
          .request(acp.methods.agent.session.prompt, {
            sessionId: "session-1",
            prompt: [{ type: "text", text: "fault" }],
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(result).toMatchObject({
          code: -32603,
          data: { code: "database_error", retryable: false },
        });
        expect((result as Error).message).not.toContain("private");
        expect((result as Error).message).not.toContain(
          "PRIVATE_DATABASE_FAILURE",
        );
      });
    },
  );

  it.each([true, false])(
    "negotiates and enforces audio=%s using standard v2 content",
    async (audio) => {
      const application = createApplication({});
      const acceptPrompt = vi.spyOn(application, "acceptPrompt");
      const agent = createAcpV2Agent({
        binding,
        application,
        promptCapabilities: { image: false, embeddedContext: true, audio },
      });
      const prompt: acp.ContentBlock[] = [
        { type: "audio", data: "aGk=", mimeType: "audio/wav" },
      ];
      const idle = Promise.withResolvers<void>();
      const client = acp
        .client()
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          if (
            params.update.sessionUpdate === "state_update" &&
            params.update.state === "idle"
          )
            idle.resolve();
        });
      await client.connectWith(agent, async (context) => {
        const initialized = await context.request(
          acp.methods.agent.initialize,
          {
            protocolVersion: acp.PROTOCOL_VERSION,
            info: { name: "test", version: "1.0.0" },
          },
        );
        expect(
          initialized.capabilities?.session?.prompt?.audio !== undefined,
        ).toBe(audio);
        const result = context.request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt,
        });
        if (audio) {
          await expect(result).resolves.toEqual({
            messageId: "user-message-1",
          });
          await idle.promise;
        } else await expect(result).rejects.toMatchObject({ code: -32602 });
      });
      expect(acceptPrompt).toHaveBeenCalledTimes(audio ? 1 : 0);
      if (audio)
        expect(acceptPrompt).toHaveBeenCalledWith(
          expect.objectContaining({ prompt }),
        );
    },
  );

  it("announces the executable command catalog at each successful Session setup", async () => {
    const updates: acp.SessionUpdate[] = [];
    const agent = createAcpV2Agent({
      binding,
      application: createApplication({}),
      promptCapabilities: { image: false, embeddedContext: false },
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
      });
    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      const setup = {
        sessionId: "session-1",
        cwd: "/workspace",
        mcpServers: [],
      };
      await context.request(acp.methods.agent.session.new, setup);
      await context.request(acp.methods.agent.session.resume, setup);
      await context.request(acp.methods.agent.session.fork, setup);
    });
    expect(
      updates.filter(
        (update) => update.sessionUpdate === "available_commands_update",
      ),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            type: "command",
            name: "help",
            description: "Show available commands (also /帮助)",
          },
        ],
      })),
    );
  });

  it("enforces the v2 initialize state machine supplied by the official SDK", async () => {
    const createSession = vi.fn<AcpApplicationPort["createSession"]>(() =>
      Promise.resolve({ sessionId: "session-1" }),
    );
    const uninitializedAgent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ createSession }),
    });

    await acp.client().connectWith(uninitializedAgent, async (context) => {
      await expect(
        context.request(acp.methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32600 });
      expect(createSession).not.toHaveBeenCalled();
    });

    const initializedAgent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ createSession }),
    });
    await acp.client().connectWith(initializedAgent, async (context) => {
      const initialize = () =>
        context.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          info: { name: "test-client", version: "1.0.0" },
        });
      const initial = await initialize();
      await expect(initialize()).resolves.toEqual(initial);
      await context.request(acp.methods.agent.session.list, {});
      await expect(Promise.resolve().then(initialize)).rejects.toMatchObject({
        code: -32600,
      });
    });
  });

  it("delivers fast consecutive Runs from each accepted cursor without duplicate history", async () => {
    const updates: acp.SessionUpdate[] = [];
    const idle = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let completed = 0;
    let sequence = 0;
    const application = createApplication({
      execute: async ({ publish }) => {
        sequence += 1;
        await publish({
          kind: "agent_message",
          messageId: `answer-${sequence}`,
          content: [{ type: "text", text: `answer-${sequence}` }],
        });
        return {
          terminalClass: "completed",
          executorState: "quiescent",
          toolEffectState: "none",
          stopReason: "end_turn",
        };
      },
    });
    const agent = createAcpV2Agent({
      binding,
      application,
      promptCapabilities: { image: false, embeddedContext: false },
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        )
          idle[completed++]?.resolve();
      });
    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
        capabilities: {},
      });
      for (const [index, text] of ["first", "second"].entries()) {
        await expect(
          context.request(acp.methods.agent.session.prompt, {
            sessionId: "session-1",
            prompt: [{ type: "text", text }],
          }),
        ).resolves.toEqual({ messageId: "user-message-1" });
        await idle[index]!.promise;
      }
    });
    expect(
      updates.filter((update) => update.sessionUpdate === "agent_message"),
    ).toMatchObject([
      { content: [{ type: "text", text: "answer-1" }] },
      { content: [{ type: "text", text: "answer-2" }] },
    ]);
  });

  it("returns the accepted user message ID and reports prompt completion through updates", async () => {
    const idle = Promise.withResolvers<void>();
    const order: string[] = [];
    const updates: acp.SessionUpdate[] = [];
    const execute = vi.fn<OutputApplication["execute"]>(async ({ publish }) => {
      await publish({
        kind: "agent_message",
        messageId: "assistant-1",
        content: [{ type: "text", text: "hello" }],
      });
      return {
        terminalClass: "completed",
        executorState: "quiescent",
        toolEffectState: "none",
        stopReason: "max_tokens",
      };
    });
    const application = createApplication({
      execute,
    });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application,
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        order.push(params.update.sessionUpdate);
        updates.push(params.update);
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        ) {
          idle.resolve();
        }
      });

    await client.connectWith(agent, async (context) => {
      const initialized = await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
        capabilities: {},
      });
      expect(initialized).toMatchObject({
        protocolVersion: acp.PROTOCOL_VERSION,
        capabilities: {
          session: { delete: {}, fork: {}, prompt: {} },
        },
      });
      expect(initialized.authMethods).toBeUndefined();
      expect(initialized.capabilities?.session?.mcp).toBeUndefined();

      const created = await context.request(acp.methods.agent.session.new, {
        cwd: "/workspace",
        mcpServers: [],
      });
      expect(created).toEqual({
        sessionId: "session-1",
        ...v2Configuration(sessionConfigurationView()),
      });

      const response = await context.request(acp.methods.agent.session.prompt, {
        sessionId: "session-1",
        prompt: [{ type: "text", text: "hi" }],
      });
      order.push("prompt_response");
      expect(response).toEqual({ messageId: "user-message-1" });
      await idle.promise;
      expect(
        updates.find((update) => update.sessionUpdate === "user_message"),
      ).toMatchObject({ messageId: response.messageId });
    });

    expect(order.slice(0, 2)).toEqual([
      "available_commands_update",
      "prompt_response",
    ]);
    expect(updates).toEqual([
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            type: "command",
            name: "help",
            description: "Show available commands (also /帮助)",
          },
        ],
      },
      {
        sessionUpdate: "user_message",
        messageId: "user-message-1",
        content: [{ type: "text", text: "hi" }],
      },
      { sessionUpdate: "state_update", state: "running" },
      {
        sessionUpdate: "session_info_update",
        title: "hi",
        updatedAt: "2026-08-30T00:00:01.000Z",
      },
      {
        sessionUpdate: "agent_message",
        messageId: "assistant-1",
        content: [{ type: "text", text: "hello" }],
      },
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "max_tokens",
      },
    ]);
  });

  it("maps draft session fork to the shared application contract", async () => {
    const forkSession = vi.fn<AcpApplicationPort["forkSession"]>(() =>
      Promise.resolve({ sessionId: "session-fork" }),
    );
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ forkSession }),
    });

    await acp.client().connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await expect(
        context.request(acp.methods.agent.session.fork, {
          sessionId: "session-1",
          cwd: "/workspace",
          mcpServers: [],
        }),
      ).resolves.toEqual({
        sessionId: "session-fork",
        ...v2Configuration(sessionConfigurationView()),
      });
    });

    expect(forkSession).toHaveBeenCalledWith({
      binding,
      sessionId: "session-1",
      cwd: "/workspace",
      additionalDirectories: [],
      mcpServers: [],
    });
  });

  it.each(["failed", "unresolved"] as const)(
    "keeps an accepted %s budget outcome asynchronous and delivers one stored notice per subscription",
    async (terminalClass) => {
      const budget = { scope: "run_cost" as const, limit: "10", used: "11" };
      const notice =
        "Model budget exceeded. No further model or tool work will be started. Scope: run_cost; limit: 10; used: 11.";
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const idle = Promise.withResolvers<void>();
      const originals: ReturnType<OutputApplication["execute"]>[] = [];
      const updates: acp.SessionUpdate[] = [];
      const replayed: acp.SessionUpdate[] = [];
      const execute = vi.fn<OutputApplication["execute"]>(({ publish }) => {
        const original = Promise.resolve().then(async () => {
          started.resolve();
          await release.promise;
          await publish({
            kind: "agent_message",
            messageId: "budget-notice-1",
            content: [{ type: "text", text: notice }],
          });
          const outcome: Awaited<ReturnType<OutputApplication["execute"]>> =
            terminalClass === "failed"
              ? {
                  terminalClass,
                  executorState: "quiescent",
                  toolEffectState: "none",
                  errorClass: "budget_exceeded",
                  budget,
                }
              : {
                  terminalClass,
                  executorState: "quiescent",
                  toolEffectState: "unknown",
                  unknownEffectSource: "unclassified",
                  errorClass: "budget_exceeded",
                  budget,
                };
          return outcome;
        });
        originals.push(original);
        void original.catch(() => undefined);
        return original;
      });
      // withOutputHistory stores events in memory. This proves v2 mapping and
      // delivery/replay ownership, rather than PostgreSQL persistence.
      const application = createApplication({ execute });
      const acceptPrompt = vi.spyOn(application, "acceptPrompt");
      const agent = createAcpV2Agent({
        binding,
        application,
        promptCapabilities: { image: false, embeddedContext: false },
      });
      const client = acp
        .client()
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          updates.push(params.update);
          if (
            params.update.sessionUpdate === "state_update" &&
            params.update.state === "idle"
          )
            idle.resolve();
        });
      try {
        await client.connectWith(agent, async (context) => {
          try {
            await context.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              info: { name: "budget-contract", version: "1" },
            });
            const accepted = await context.request(
              acp.methods.agent.session.prompt,
              {
                sessionId: "session-1",
                prompt: [
                  { type: "text", text: "accepted before budget settlement" },
                ],
              },
            );
            expect(accepted).toEqual({ messageId: "user-message-1" });
            await started.promise;
            expect(
              updates.filter(
                (update) => update.sessionUpdate === "agent_message",
              ),
            ).toEqual([]);
            release.resolve();
            await Promise.all(originals);
            await idle.promise;
            expect(
              updates.filter(
                (update) => update.sessionUpdate === "agent_message",
              ),
            ).toEqual([
              {
                sessionUpdate: "agent_message",
                messageId: "budget-notice-1",
                content: [{ type: "text", text: notice }],
              },
            ]);
            await expect(
              context.request(acp.methods.agent.session.list, {}),
            ).resolves.toMatchObject({
              sessions: [],
            });
          } finally {
            release.resolve();
            await Promise.allSettled(originals);
          }
        });

        const saved = await application.readSessionOutput({
          binding,
          sessionId: "session-1",
          afterSequence: 0,
        });
        expect(saved.events).toEqual([
          {
            kind: "agent_message",
            messageId: "budget-notice-1",
            content: [{ type: "text", text: notice }],
          },
        ]);
        const resumeSession = vi
          .spyOn(application, "resumeSession")
          .mockImplementation(async (input) => {
            const output = await application.readSessionOutput({
              binding: input.binding,
              sessionId: input.sessionId,
              afterSequence: 0,
            });
            return {
              sequence: output.sequence,
              replay: input.replayFromStart
                ? [...output.events, output.state]
                : [],
            };
          });
        const replayAgent = createAcpV2Agent({
          binding: { ...binding, connectionId: "budget-replay-connection" },
          application,
          promptCapabilities: { image: false, embeddedContext: false },
        });
        const replayClient = acp
          .client()
          .onNotification(acp.methods.client.session.update, ({ params }) => {
            replayed.push(params.update);
          });
        await replayClient.connectWith(replayAgent, async (context) => {
          await context.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            info: { name: "budget-replay", version: "1" },
          });
          await context.request(acp.methods.agent.session.resume, {
            sessionId: "session-1",
            cwd: "/workspace",
            mcpServers: [],
            replayFrom: { type: "start" },
          });
        });
        expect(
          replayed.filter((update) => update.sessionUpdate === "agent_message"),
        ).toEqual([
          {
            sessionUpdate: "agent_message",
            messageId: "budget-notice-1",
            content: [{ type: "text", text: notice }],
          },
        ]);
        expect(resumeSession).toHaveBeenCalledOnce();
        expect(acceptPrompt).toHaveBeenCalledOnce();
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await Promise.allSettled(originals);
      }
    },
  );

  it("delivers an admission soft notice on the first v2 snapshot before completion and replays it without another execution", async () => {
    const text =
      "Organization daily model budget warning. Limit: 10; used: 10.";
    const warning: SessionEvent = {
      kind: "agent_message",
      messageId: "admission-soft-warning-1",
      content: [{ type: "text", text }],
    };
    const completed: ExecuteRunResult = {
      terminalClass: "completed",
      executorState: "quiescent",
      toolEffectState: "none",
      stopReason: "end_turn",
    };
    const completion = Promise.withResolvers<ExecuteRunResult>();
    const idle = Promise.withResolvers<void>();
    const updates: acp.SessionUpdate[] = [];
    const replayed: acp.SessionUpdate[] = [];
    const execute = vi.fn<OutputApplication["execute"]>(
      () => completion.promise,
    );
    // The shared acceptance hook writes the original memory store. This is a
    // protocol mapping/replay check, not PostgreSQL or actual Provider evidence.
    const application = createApplication({ execute }, [warning]);
    const acceptedCompletions: Promise<ExecuteRunResult>[] = [];
    const originalAccept = application.acceptPrompt.bind(application);
    const acceptPrompt = vi.fn<typeof originalAccept>(async (input) => {
      const accepted = await originalAccept(input);
      acceptedCompletions.push(accepted.completion);
      return accepted;
    });
    application.acceptPrompt = acceptPrompt;
    const agent = createAcpV2Agent({
      binding,
      application,
      promptCapabilities: { image: false, embeddedContext: false },
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        )
          idle.resolve();
      });
    try {
      await client.connectWith(agent, async (context) => {
        try {
          await context.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            info: { name: "admission-warning", version: "1" },
          });
          await expect(
            context.request(acp.methods.agent.session.prompt, {
              sessionId: "session-1",
              prompt: [
                { type: "text", text: "held with only an admission notice" },
              ],
            }),
          ).resolves.toEqual({ messageId: "user-message-1" });
          await vi.waitFor(() =>
            expect(
              updates.some(
                (update) => update.sessionUpdate === "agent_message",
              ),
            ).toBe(true),
          );
          expect(
            updates.filter(
              (update) => update.sessionUpdate === "agent_message",
            ),
          ).toEqual([
            {
              sessionUpdate: "agent_message",
              messageId: "admission-soft-warning-1",
              content: [{ type: "text", text }],
            },
          ]);
          expect(
            updates.some((update) => update.sessionUpdate === "usage_update"),
          ).toBe(false);
          expect(
            updates.some(
              (update) =>
                update.sessionUpdate === "state_update" &&
                update.state === "idle",
            ),
          ).toBe(false);
          const first = await application.readSessionOutput({
            binding,
            sessionId: "session-1",
            afterSequence: 0,
          });
          expect(first.events).toEqual([warning]);
          expect(first.state).toMatchObject({
            kind: "state",
            state: "running",
          });
          completion.resolve(completed);
          await Promise.all(acceptedCompletions);
          await idle.promise;
          expect(
            updates.filter(
              (update) => update.sessionUpdate === "agent_message",
            ),
          ).toHaveLength(1);
          expect(updates).toContainEqual({
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          });
          await expect(
            context.request(acp.methods.agent.session.list, {}),
          ).resolves.toMatchObject({ sessions: [] });
        } finally {
          completion.resolve(completed);
          await Promise.allSettled([
            completion.promise,
            ...acceptedCompletions,
          ]);
        }
      });

      const resumeSession = vi
        .spyOn(application, "resumeSession")
        .mockImplementation(async (input) => {
          const output = await application.readSessionOutput({
            binding: input.binding,
            sessionId: input.sessionId,
            afterSequence: 0,
          });
          return {
            sequence: output.sequence,
            replay: input.replayFromStart
              ? [...output.events, output.state]
              : [],
          };
        });
      const replayAgent = createAcpV2Agent({
        binding: { ...binding, connectionId: "admission-warning-replay" },
        application,
        promptCapabilities: { image: false, embeddedContext: false },
      });
      const replayClient = acp
        .client()
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          replayed.push(params.update);
        });
      await replayClient.connectWith(replayAgent, async (context) => {
        await context.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          info: { name: "admission-warning-replay", version: "1" },
        });
        await context.request(acp.methods.agent.session.resume, {
          sessionId: "session-1",
          cwd: "/workspace",
          mcpServers: [],
          replayFrom: { type: "start" },
        });
      });
      expect(
        replayed.filter((update) => update.sessionUpdate === "agent_message"),
      ).toEqual([
        {
          sessionUpdate: "agent_message",
          messageId: "admission-soft-warning-1",
          content: [{ type: "text", text }],
        },
      ]);
      expect(resumeSession).toHaveBeenCalledOnce();
      expect(acceptPrompt).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(
        (
          await application.readSessionOutput({
            binding,
            sessionId: "session-1",
            afterSequence: 0,
          })
        ).events,
      ).toEqual([warning]);
    } finally {
      completion.resolve(completed);
      await Promise.allSettled([completion.promise, ...acceptedCompletions]);
    }
  });

  it("replays durable history only when resume starts at the beginning", async () => {
    const updates: acp.SessionUpdate[] = [];
    const resumeSession = vi.fn<AcpApplicationPort["resumeSession"]>(() =>
      Promise.resolve({
        sequence: 1,
        replay: [
          {
            kind: "user_message",
            messageId: "message-1",
            content: [{ type: "text", text: "past" }],
          },
          { kind: "state", state: "running" },
        ],
      }),
    );
    const application = createApplication({
      resumeSession,
    });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: true, embeddedContext: true },
      application,
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
      });

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await context.request(acp.methods.agent.session.resume, {
        sessionId: "session-1",
        cwd: "/workspace",
        mcpServers: [],
        replayFrom: { type: "start" },
      });
    });

    expect(resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({ replayFromStart: true }),
    );
    expect(updates).toEqual([
      {
        sessionUpdate: "user_message",
        messageId: "message-1",
        content: [{ type: "text", text: "past" }],
      },
      { sessionUpdate: "state_update", state: "running" },
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          {
            type: "command",
            name: "help",
            description: "Show available commands (also /帮助)",
          },
        ],
      },
    ]);
  });

  it("emits idle only after application-level cancellation settles", async () => {
    const started = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const execute = vi.fn<OutputApplication["execute"]>(async () => {
      started.resolve();
      await cancelled.promise;
      return {
        terminalClass: "cancelled",
        executorState: "quiescent",
        toolEffectState: "none",
      };
    });
    const cancelRun = vi.fn<AcpApplicationPort["cancelRun"]>(() => {
      cancelled.resolve();
      return Promise.resolve();
    });
    const application = createApplication({
      execute,
      cancelRun,
    });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: true, embeddedContext: true },
      application,
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        ) {
          expect(params.update.stopReason).toBe("cancelled");
          idle.resolve();
        }
      });

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await context.request(acp.methods.agent.session.prompt, {
        sessionId: "session-1",
        prompt: [{ type: "text", text: "wait" }],
      });
      await started.promise;
      await context.notify(acp.methods.agent.session.cancel, {
        sessionId: "session-1",
      });
      await idle.promise;
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(cancelRun).toHaveBeenCalledOnce();
  });

  it("does not invent an idle failure while durable recovery owns the Run outcome", async () => {
    const updates: acp.SessionUpdate[] = [];
    const failure = new RunRecoveryRequiredError(
      "Run event persistence requires recovery",
      new Error("database unavailable"),
    );
    const execute = vi.fn<OutputApplication["execute"]>(() =>
      Promise.reject(failure),
    );
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ execute }),
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
      });

    const connection = client.connect(agent);
    try {
      await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: "session-1",
        prompt: [{ type: "text", text: "recover" }],
      });
      await connection.closed;
      expect(connection.signal.reason).toBe(failure);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      connection.close();
    }

    expect(
      updates.some(
        (update) =>
          update.sessionUpdate === "state_update" && update.state === "idle",
      ),
    ).toBe(false);
    expect(updates).toEqual(
      expect.arrayContaining([
        {
          sessionUpdate: "user_message",
          messageId: "user-message-1",
          content: [{ type: "text", text: "recover" }],
        },
      ]),
    );
  });

  it("delegates cancellation even when this connection did not start the Run", async () => {
    const cancelRun = vi.fn<AcpApplicationPort["cancelRun"]>(() =>
      Promise.resolve(),
    );
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: true, embeddedContext: true },
      application: createApplication({ cancelRun }),
    });
    const client = acp.client();

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "replacement-client", version: "1.0.0" },
      });
      await context.notify(acp.methods.agent.session.cancel, {
        sessionId: "session-1",
      });
      await vi.waitFor(() => expect(cancelRun).toHaveBeenCalledOnce());
    });

    expect(cancelRun).toHaveBeenCalledWith({ binding, sessionId: "session-1" });
  });

  it("rejects prompt content that was not advertised during initialization", async () => {
    const acceptPrompt = vi.fn<OutputApplication["acceptPrompt"]>(() =>
      Promise.reject(new Error("unsupported prompt reached application")),
    );
    const application = createApplication({ acceptPrompt });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application,
    });
    const client = acp.client();

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await expect(
        context.request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        }),
      ).rejects.toThrow("Prompt content type image is not supported");
    });

    expect(acceptPrompt).not.toHaveBeenCalled();
  });

  it("reports a stale access binding before checking cached prompt capabilities", async () => {
    const assertAccess = vi.fn<AcpApplicationPort["assertAccess"]>(() =>
      Promise.reject(
        new DomainError(
          "connection_binding_stale",
          "Agent access changed; reconnect",
        ),
      ),
    );
    const acceptPrompt = vi.fn<OutputApplication["acceptPrompt"]>();
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ assertAccess, acceptPrompt }),
    });
    const client = acp.client();

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await expect(
        context.request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        }),
      ).rejects.toMatchObject({
        code: -32020,
        message: "Agent request failed",
        data: { code: "internal_error", retryable: false },
      });
    });

    expect(assertAccess).toHaveBeenCalledWith({ binding });
    expect(acceptPrompt).not.toHaveBeenCalled();
  });

  it("maps the complete v2 baseline and advertised session lifecycle surface", async () => {
    const createSession = vi.fn<AcpApplicationPort["createSession"]>(() =>
      Promise.resolve({ sessionId: "session-created" }),
    );
    const listSessions = vi.fn<AcpApplicationPort["listSessions"]>(() =>
      Promise.resolve({
        sessions: [
          {
            sessionId: "session-created",
            cwd: "/workspace",
            title: "Session title",
            updatedAt: "2026-08-30T00:00:02.000Z",
          },
        ],
        nextCursor: "cursor-next",
      }),
    );
    const closeSession = vi.fn<AcpApplicationPort["closeSession"]>(() =>
      Promise.resolve(),
    );
    const deleteSession = vi.fn<AcpApplicationPort["deleteSession"]>(() =>
      Promise.resolve(),
    );
    const permissions = { attach: vi.fn(), detach: vi.fn() };
    const application = createApplication({
      createSession,
      listSessions,
      closeSession,
      deleteSession,
    });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application,
      permissions,
    });

    await acp.client().connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await expect(
        context.request(acp.methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [
            {
              type: "http",
              name: "docs",
              url: "https://mcp.example.test/mcp",
              headers: [{ name: "authorization", value: "Bearer token" }],
            },
          ],
        }),
      ).resolves.toEqual({
        sessionId: "session-created",
        ...v2Configuration(sessionConfigurationView()),
      });
      await expect(
        context.request(acp.methods.agent.session.list, {
          cwd: "/workspace",
          cursor: "cursor-current",
        }),
      ).resolves.toEqual({
        sessions: [
          {
            sessionId: "session-created",
            cwd: "/workspace",
            title: "Session title",
            updatedAt: "2026-08-30T00:00:02.000Z",
          },
        ],
        nextCursor: "cursor-next",
      });
      closeSession.mockRejectedValueOnce(
        new acp.RequestError(-32020, "denied"),
      );
      await expect(
        context.request(acp.methods.agent.session.close, {
          sessionId: "session-created",
        }),
      ).rejects.toThrow("denied");
      expect(permissions.detach).not.toHaveBeenCalled();
      await expect(
        context.request(acp.methods.agent.session.close, {
          sessionId: "session-created",
        }),
      ).resolves.toEqual({});
      expect(permissions.detach).toHaveBeenCalledExactlyOnceWith(
        "session-created",
      );
      deleteSession.mockRejectedValueOnce(
        new acp.RequestError(-32020, "denied"),
      );
      await expect(
        context.request(acp.methods.agent.session.delete, {
          sessionId: "session-created",
        }),
      ).rejects.toThrow("denied");
      expect(permissions.detach).toHaveBeenCalledOnce();
      await expect(
        context.request(acp.methods.agent.session.delete, {
          sessionId: "session-created",
        }),
      ).resolves.toEqual({});
      expect(permissions.detach).toHaveBeenCalledTimes(2);
    });

    expect(createSession).toHaveBeenCalledWith({
      binding,
      cwd: "/workspace",
      additionalDirectories: [],
      mcpServers: [
        {
          type: "http",
          name: "docs",
          url: "https://mcp.example.test/mcp",
          headers: [{ name: "authorization", value: "Bearer token" }],
        },
      ],
    });
    expect(listSessions).toHaveBeenCalledWith({
      binding,
      cwd: "/workspace",
      cursor: "cursor-current",
    });
    expect(closeSession).toHaveBeenCalledWith({
      binding,
      sessionId: "session-created",
    });
    expect(deleteSession).toHaveBeenCalledWith({
      binding,
      sessionId: "session-created",
    });
  });

  it("accepts baseline and advertised prompt blocks while rejecting undeclared audio", async () => {
    const acceptPrompt = vi.fn<OutputApplication["acceptPrompt"]>(() =>
      Promise.resolve({
        outputSequence: 0,
        runId: "run-1",
        requestId: "request-1",
        sessionId: "session-1",
        userMessageId: "user-message-1",
        snapshot: createApplicationSnapshot(),
      }),
    );
    const idle = Promise.withResolvers<void>();
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: true, embeddedContext: true },
      application: createApplication({ acceptPrompt }),
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        ) {
          idle.resolve();
        }
      });

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      const supported: acp.ContentBlock[] = [
        { type: "text", text: "inspect" },
        {
          type: "resource_link",
          name: "notes",
          uri: "file:///workspace/notes.txt",
        },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        {
          type: "resource",
          resource: {
            uri: "file:///workspace/context.txt",
            mimeType: "text/plain",
            text: "context",
          },
        },
      ];
      await expect(
        context.request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt: supported,
        }),
      ).resolves.toEqual({ messageId: "user-message-1" });
      await idle.promise;
      await expect(
        context.request(acp.methods.agent.session.prompt, {
          sessionId: "session-1",
          prompt: [{ type: "audio", data: "aGVsbG8=", mimeType: "audio/wav" }],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    expect(acceptPrompt).toHaveBeenCalledTimes(1);
  });

  it("serializes every v2 update variant emitted by the shared application", async () => {
    const updates: acp.SessionUpdate[] = [];
    const idle = Promise.withResolvers<void>();
    const execute = vi.fn<OutputApplication["execute"]>(async ({ publish }) => {
      await publish({
        kind: "agent_thought",
        messageId: "thought-1",
        content: [{ type: "text", text: "reasoning" }],
      });
      await publish({
        kind: "usage",
        used: 120,
        size: 2_000,
        cost: { amount: 0.02, currency: "USD" },
        measurement: {
          inputTokens: 100,
          outputTokens: 20,
          cost: { amount: 0.02, currency: "USD", source: "provider_reported" },
        },
      });
      await publish({
        kind: "tool_call",
        initial: true,
        toolCallId: "call-1",
        title: "Run command",
        modelName: "bash",
        arguments: { command: "pwd" },
        status: "in_progress",
      });
      await publish({
        kind: "tool_call",
        initial: false,
        toolCallId: "call-1",
        status: "cancelled",
        content: [{ type: "text", text: "cancelled" }],
      });
      return {
        terminalClass: "unresolved",
        executorState: "quiescent",
        toolEffectState: "unknown",
        unknownEffectSource: "runtime_mcp",
        errorClass: "tool_effect_unknown",
      };
    });
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ execute }),
    });
    const client = acp
      .client()
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params.update);
        if (
          params.update.sessionUpdate === "state_update" &&
          params.update.state === "idle"
        ) {
          idle.resolve();
        }
      });

    await client.connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await context.request(acp.methods.agent.session.prompt, {
        sessionId: "session-1",
        prompt: [{ type: "text", text: "run" }],
      });
      await idle.promise;
    });

    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      "user_message",
      "state_update",
      "session_info_update",
      "agent_thought",
      "usage_update",
      "tool_call_update",
      "tool_call_update",
      "state_update",
    ]);
    expect(
      updates.find((update) => update.sessionUpdate === "usage_update"),
    ).toEqual({
      sessionUpdate: "usage_update",
      used: 120,
      size: 2_000,
      cost: { amount: 0.02, currency: "USD" },
    });
    expect(updates.at(-1)).toEqual({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "_unresolved",
    });
  });

  it("rejects unknown v2 replay cursors instead of guessing their meaning", async () => {
    const resumeSession = vi.fn<AcpApplicationPort["resumeSession"]>();
    const agent = createAcpV2Agent({
      binding,
      promptCapabilities: { image: false, embeddedContext: false },
      application: createApplication({ resumeSession }),
    });

    await acp.client().connectWith(agent, async (context) => {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
      });
      await expect(
        context.request(acp.methods.agent.session.resume, {
          sessionId: "session-1",
          cwd: "/workspace",
          mcpServers: [],
          replayFrom: {
            type: "message",
            messageId: "message-1",
          } as unknown as acp.ReplayFrom,
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });

    expect(resumeSession).not.toHaveBeenCalled();
  });
});

function createApplication(
  overrides: Partial<OutputApplication> = {},
  admissionEvents: readonly SessionEvent[] = [],
): AcpApplicationPort {
  return withOutputHistory(
    {
      assertAccess: vi.fn(() => Promise.resolve()),
      getSessionConfiguration: vi.fn(() =>
        Promise.resolve(sessionConfigurationView()),
      ),
      setSessionConfiguration: vi.fn(() =>
        Promise.resolve(sessionConfigurationView()),
      ),
      createSession: vi.fn(() => Promise.resolve({ sessionId: "session-1" })),
      listSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
      deleteSession: vi.fn(() => Promise.resolve()),
      forkSession: vi.fn(() => Promise.resolve({ sessionId: "session-fork" })),
      resumeSession: vi.fn(() => Promise.resolve({ replay: [], sequence: 0 })),
      closeSession: vi.fn(() => Promise.resolve()),
      cancelRun: vi.fn(() => Promise.resolve()),
      acceptPrompt: vi.fn((): Promise<AcceptedAcpRun> =>
        Promise.resolve({
          outputSequence: 0,
          runId: "run-1",
          requestId: "request-1",
          sessionId: "session-1",
          userMessageId: "user-message-1",
          snapshot: createApplicationSnapshot(),
        }),
      ),
      execute: vi.fn<OutputApplication["execute"]>(() =>
        Promise.resolve({
          terminalClass: "completed",
          executorState: "quiescent",
          toolEffectState: "none",
          stopReason: "end_turn",
        }),
      ),
      ...overrides,
    },
    { title: "hi", updatedAt: "2026-08-30T00:00:01.000Z" },
    admissionEvents,
  );
}

function createApplicationSnapshot(): AcceptedAcpRun["snapshot"] {
  return {
    organizationId: "organization-1",
    providerConnectionId: "connection-1",
    modelProfileId: "profile-1",
    configurationRevision: 1,
    accessRevision: "access-1",
    deadlineAt: new Date("2026-08-30T00:10:00Z"),
    agentSpecRevision: "config-1",
    executionRevision: "execution-1",
    runtimeMcpSourceDigest: "a".repeat(64),
    agentExecutionSpecDigest: "b".repeat(64),
    runtime: {
      revision: "runtime-1",
      executionId: "runtime-execution-1",
      mcpEndpoint: "http://runtime-1:8080/mcp",
      connectionId: "rci_11111111111111111111111111111111",
    },
    executionSpec: {
      systemPrompt: "system",
      contextPolicyVersion: "context-v1",
      skillInstructions: [],
      model: {
        baseUrl: "https://api.example.test/v1",
        model: "model",
        contextWindow: 32_000,
        maxOutputTokens: 2_048,
        supportsImages: false,
      },
      maxModelRequests: 8,
    },
    clientMcpRevisionId: "mcp-1",
  };
}
