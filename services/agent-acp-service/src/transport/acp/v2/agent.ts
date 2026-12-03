import { v2 as acp } from "../sdk.js";
import { fileContent } from "./file-content.js";
import { v2Configuration } from "../configuration.js";
import { permissionRequest, permissionResolution, v2Permission } from "../permission-request.js";
import type {
  PermissionConnectionsPort,
  PermissionRequest,
  PermissionResolution,
} from "../../../ports/tool-permissions.js";
import { createAcpDispatcher } from "../../../telemetry/acp-dispatch.js";

import { errorCapability } from "../../../domain/error-catalog.js";
import { publicError } from "../../public-error.js";
import { availableCommands } from "../../../domain/slash-commands.js";
import type { ClientMcpInput } from "../../../domain/mcp.js";
import type { ConnectionBinding, ContentBlock } from "../../../domain/types.js";
import type {
  AcpApplicationPort,
  SubmittedAcpRun,
  SessionEvent,
} from "../../../ports/acp-application.js";
import { SessionOutputStreams, sessionOutputKey } from "../session-output.js";
import { ConnectionTasks } from "../connection-tasks.js";

export type CreateAcpAgentInput = {
  binding: ConnectionBinding;
  promptCapabilities: { image: boolean; embeddedContext: boolean; audio?: boolean };
  application: AcpApplicationPort;
  outputs?: SessionOutputStreams;
  tasks?: ConnectionTasks;
  permissions?: PermissionConnectionsPort;
};

export function createAcpV2Agent({
  binding,
  promptCapabilities,
  application: originalApplication,
  outputs = new SessionOutputStreams(),
  tasks = new ConnectionTasks(),
  permissions,
}: CreateAcpAgentInput): acp.AgentApp {
  const application = tasks.wrap(originalApplication);
  const dispatch = createAcpDispatcher("v2", binding);
  let connection: acp.AgentConnection;
  let client: acp.AgentConnection["client"];
  const attachPermission = (sessionId: string) =>
    permissions?.attach({
      binding,
      sessionId,
      signal: connection.signal,
      tasks,
      request: (request, signal) =>
        permissionRequest(
          () =>
            client.request(acp.methods.client.session.requestPermission, v2Permission(request), {
              cancellationSignal: signal,
            }),
          signal,
          (error) => connection.close(error),
          tasks,
        ),
      resolved: (request: PermissionRequest, reason: PermissionResolution) =>
        client.notify(acp.methods.client.session.update, permissionResolution(request, reason)),
    });
  const sessionSetup = async (sessionId: string) => {
    const result = v2Configuration(
      await mapError(() => application.getSessionConfiguration({ binding, sessionId })),
    );
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: availableCommands().map((command) => ({
          ...command,
          type: "command" as const,
        })),
      },
    });
    return result;
  };
  const attach = async (sessionId: string) => {
    const output = await mapError(() => application.readSessionOutput({ binding, sessionId }));
    const attached = await outputs.attach({
      keepExisting: true,
      configurationInResponse: true,
      identity: binding,
      afterSequence: output.sequence,
      initialState: output.state,
      key: sessionOutputKey(binding, sessionId),
      connectionId: binding.connectionId,
      signal: connection.signal,
      onFailure: (error) => connection.close(error),
      read: (cursor) =>
        application.readSessionOutput({
          binding,
          sessionId,
          ...(cursor === undefined ? {} : { afterSequence: cursor }),
        }),
      send: (event) =>
        sendEvent(event, (update) =>
          client.notify(acp.methods.client.session.update, { sessionId, update }),
        ),
    });
    if (attached) attachPermission(sessionId);
  };
  return acp
    .agent({ name: "antnest-agent-acp-service" })
    .onConnect((opened) => {
      connection = opened;
      client = tasks.wrap(opened.client);
      const stop = () => void tasks.close();
      if (opened.signal.aborted) stop();
      else opened.signal.addEventListener("abort", stop, { once: true });
      const disconnected = () => {
        outputs.disconnect(binding.connectionId);
        return tasks.close();
      };
      void opened.closed.then(disconnected, disconnected).catch(() => undefined);
    })
    .onRequest(acp.methods.agent.initialize, ({ params, requestId }) =>
      dispatch("initialize", params, requestId, () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        info: {
          name: "antnest-agent-acp-service",
          title: "Antnest Agent",
          version: "0.1.0",
        },
        capabilities: {
          session: {
            delete: {},
            fork: {},
            prompt: {
              ...(promptCapabilities.image ? { image: {} } : {}),
              ...(promptCapabilities.audio ? { audio: {} } : {}),
              ...(promptCapabilities.embeddedContext ? { embeddedContext: {} } : {}),
            },
          },
        },
        _meta: { "antnest.dev/errors": errorCapability },
      })),
    )
    .onRequest(acp.methods.agent.session.new, ({ params, requestId }) =>
      dispatch("session/new", params, requestId, async () => {
        const result = await mapError(() =>
          application.createSession({
            binding,
            cwd: params.cwd,
            additionalDirectories: [...(params.additionalDirectories ?? [])],
            mcpServers: toClientMcpInputs(params.mcpServers ?? []),
          }),
        );
        await attach(result.sessionId);
        return { ...result, ...(await sessionSetup(result.sessionId)) };
      }),
    )
    .onRequest(acp.methods.agent.session.list, ({ params, requestId }) =>
      dispatch("session/list", params, requestId, async () => {
        const result = await mapError(() =>
          application.listSessions({
            binding,
            ...(params.cwd === null || params.cwd === undefined ? {} : { cwd: params.cwd }),
            ...(params.cursor === null || params.cursor === undefined
              ? {}
              : { cursor: params.cursor }),
          }),
        );
        return {
          sessions: result.sessions.map((session) => ({
            sessionId: session.sessionId,
            cwd: session.cwd,
            ...(session.title === undefined ? {} : { title: session.title }),
            ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
          })),
          ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        };
      }),
    )
    .onRequest(acp.methods.agent.session.delete, ({ params, requestId }) =>
      dispatch("session/delete", params, requestId, async () => {
        await mapError(() => application.deleteSession({ binding, sessionId: params.sessionId }));
        outputs.detach(sessionOutputKey(binding, params.sessionId));
        permissions?.detach(params.sessionId);
        return {};
      }),
    )
    .onRequest(acp.methods.agent.session.fork, ({ params, requestId }) =>
      dispatch("session/fork", params, requestId, async () => {
        const result = await mapError(() =>
          application.forkSession({
            binding,
            sessionId: params.sessionId,
            cwd: params.cwd,
            additionalDirectories: [...(params.additionalDirectories ?? [])],
            mcpServers: toClientMcpInputs(params.mcpServers ?? []),
          }),
        );
        await attach(result.sessionId);
        return { ...result, ...(await sessionSetup(result.sessionId)) };
      }),
    )
    .onRequest(acp.methods.agent.session.resume, ({ params, requestId }) =>
      dispatch("session/resume", params, requestId, async () => {
        if (
          params.replayFrom !== null &&
          params.replayFrom !== undefined &&
          params.replayFrom.type !== "start"
        ) {
          throw acp.RequestError.invalidParams(
            { replayFrom: params.replayFrom },
            "Only replayFrom=start is supported",
          );
        }
        const result = await mapError(() =>
          application.resumeSession({
            binding,
            sessionId: params.sessionId,
            cwd: params.cwd,
            additionalDirectories: [...(params.additionalDirectories ?? [])],
            mcpServers: toClientMcpInputs(params.mcpServers ?? []),
            replayFromStart: params.replayFrom?.type === "start",
          }),
        );
        for (const event of result.replay) {
          await sendEvent(event, (update) =>
            client.notify(acp.methods.client.session.update, {
              sessionId: params.sessionId,
              update,
            }),
          );
        }
        const initialState = result.replay.find((event) => event.kind === "state");
        const attached = await outputs.attach({
          key: sessionOutputKey(binding, params.sessionId),
          identity: binding,
          connectionId: binding.connectionId,
          afterSequence: result.sequence,
          configurationInResponse: true,
          ...(initialState === undefined ? {} : { initialState }),
          signal: connection.signal,
          onFailure: (error) => connection.close(error),
          read: (cursor) =>
            application.readSessionOutput({
              binding,
              sessionId: params.sessionId,
              ...(cursor === undefined ? {} : { afterSequence: cursor }),
            }),
          send: (event) =>
            sendEvent(event, (update) =>
              client.notify(acp.methods.client.session.update, {
                sessionId: params.sessionId,
                update,
              }),
            ),
        });
        if (attached) attachPermission(params.sessionId);
        return sessionSetup(params.sessionId);
      }),
    )
    .onRequest(acp.methods.agent.session.setConfigOption, ({ params, requestId }) =>
      dispatch("session/set_config_option", params, requestId, async () => {
        if (params.type !== "id" && params.type !== "boolean")
          throw acp.RequestError.invalidParams(undefined, "Unsupported configuration value type");
        if (typeof params.value !== "string" && typeof params.value !== "boolean")
          throw acp.RequestError.invalidParams(undefined, "Unsupported configuration value");
        await attach(params.sessionId);
        const result = await mapError(() =>
          application.setSessionConfiguration({
            binding,
            sessionId: params.sessionId,
            configId: params.configId,
            value: params.value as string | boolean,
          }),
        );
        const key = sessionOutputKey(binding, params.sessionId);
        outputs.invalidate(key);
        await outputs.flush(key, binding.connectionId);
        return v2Configuration(result);
      }),
    )
    .onRequest(acp.methods.agent.session.close, ({ params, requestId }) =>
      dispatch("session/close", params, requestId, async () => {
        await mapError(() => application.closeSession({ binding, sessionId: params.sessionId }));
        const key = sessionOutputKey(binding, params.sessionId);
        outputs.invalidate(key);
        await outputs.flush(key);
        outputs.detach(key);
        permissions?.detach(params.sessionId);
        return {};
      }),
    )
    .onRequest(acp.methods.agent.session.prompt, ({ params, requestId }) =>
      dispatch("session/prompt", params, requestId, async () => {
        if (!isPromptSupported(params.prompt, promptCapabilities)) {
          await mapError(() => application.assertAccess({ binding }));
          assertPromptSupported(params.prompt, promptCapabilities);
        }
        const key = sessionOutputKey(binding, params.sessionId);
        let observing = false;
        const accepted = await mapError(() =>
          application.acceptPrompt({
            binding,
            sessionId: params.sessionId,
            prompt: toDomainContent(params.prompt),
            outputChanged: () => {
              if (observing) outputs.invalidate(key);
            },
          }),
        );
        attachPermission(params.sessionId);
        setImmediate(() => {
          void observeRun({
            application,
            accepted,
            sessionId: params.sessionId,
            prompt: params.prompt,
            connection,
            client,
            outputs,
            binding,
            enableOutputChanges: () => {
              observing = true;
              outputs.invalidate(key);
            },
          });
        });
        return { messageId: accepted.userMessageId };
      }),
    )
    .onNotification(acp.methods.agent.session.cancel, ({ params }) =>
      dispatch("session/cancel", params, undefined, () =>
        mapError(() => application.cancelRun({ binding, sessionId: params.sessionId })),
      ),
    );
}

async function observeRun({
  application,
  accepted,
  sessionId,
  prompt,
  connection,
  client,
  outputs,
  binding,
  enableOutputChanges,
}: {
  application: AcpApplicationPort;
  accepted: SubmittedAcpRun;
  sessionId: string;
  prompt: acp.ContentBlock[];
  connection: acp.AgentConnection;
  client: acp.AgentConnection["client"];
  outputs: SessionOutputStreams;
  binding: ConnectionBinding;
  enableOutputChanges: () => void;
}): Promise<void> {
  const key = sessionOutputKey(binding, sessionId);
  try {
    if (!connection.signal.aborted)
      await outputs.attach({
        key,
        afterSequence: accepted.outputSequence,
        identity: binding,
        initialState: { kind: "state", state: "running" },
        connectionId: binding.connectionId,
        signal: connection.signal,
        onFailure: (error) => connection.close(error),
        waitForDelivery: false,
        read: (cursor) =>
          application.readSessionOutput({
            binding,
            sessionId,
            ...(cursor === undefined ? {} : { afterSequence: cursor }),
          }),
        send: (event) =>
          event.kind === "user_message" && event.messageId === accepted.userMessageId
            ? Promise.resolve()
            : sendEvent(event, (update) =>
                client.notify(acp.methods.client.session.update, { sessionId, update }),
              ),
        beforeFirst: async () => {
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: toAcpUpdate({
              kind: "user_message",
              messageId: accepted.userMessageId,
              content: toDomainContent(prompt),
            }),
          });
          await client.notify(acp.methods.client.session.update, {
            sessionId,
            update: toAcpUpdate({ kind: "state", state: "running" }),
          });
        },
      });
    // Durable changes belong to the Session, not the initiating connection.
    // A replacement subscription still needs hints when this attach was skipped
    // or cancelled; keep the live connection's initial replay ordering intact.
    enableOutputChanges();
    await accepted.completion;
  } catch (error) {
    connection.close(error);
  } finally {
    enableOutputChanges();
    if (!connection.signal.aborted) {
      outputs.invalidate(key);
      await outputs.flush(key, binding.connectionId);
    }
  }
}

const idleStopReasons = {
  end_turn: { stopReason: "end_turn" },
  max_tokens: { stopReason: "max_tokens" },
  max_turn_requests: { stopReason: "max_turn_requests" },
  refusal: { stopReason: "refusal" },
  cancelled: { stopReason: "cancelled" },
  _failed: { stopReason: "_failed" },
  _unresolved: { stopReason: "_unresolved" },
} as const satisfies Record<
  NonNullable<Extract<SessionEvent, { kind: "state" }>["stopReason"]>,
  acp.IdleStateUpdate
>;

async function sendEvent(
  event: SessionEvent,
  send: (update: acp.SessionUpdate) => Promise<void>,
): Promise<void> {
  if (
    (event.kind === "agent_message" || event.kind === "agent_thought") &&
    event.responseId !== undefined
  ) {
    const messageId = event.responseId;
    for (const content of event.content) {
      const block = content as acp.ContentBlock;
      await send(
        event.kind === "agent_message"
          ? { sessionUpdate: "agent_message_chunk", messageId, content: block }
          : { sessionUpdate: "agent_thought_chunk", messageId, content: block },
      );
    }
    return;
  }
  await send(toAcpUpdate(event));
}

function toAcpUpdate(event: SessionEvent): acp.SessionUpdate {
  switch (event.kind) {
    case "session_info":
      return {
        sessionUpdate: "session_info_update",
        title: event.title,
        updatedAt: event.updatedAt,
      };
    case "configuration":
      return { sessionUpdate: "config_option_update", ...v2Configuration(event.configuration) };
    case "plan":
      return {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "current", entries: event.entries },
      };
    case "user_message":
    case "agent_message":
    case "agent_thought": {
      const message = {
        messageId: event.messageId,
        content: event.content as acp.ContentBlock[],
      };
      return event.kind === "user_message"
        ? { sessionUpdate: "user_message", ...message }
        : event.kind === "agent_message"
          ? { sessionUpdate: "agent_message", ...message }
          : { sessionUpdate: "agent_thought", ...message };
    }
    case "tool_call":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        ...(event.toolKind === undefined ? {} : { kind: event.toolKind }),
        ...(event.file === undefined
          ? event.locations === undefined
            ? {}
            : { locations: event.locations }
          : { locations: [{ path: event.file.path }] }),
        ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
        ...(event.modelName === undefined ? {} : { name: event.modelName }),
        ...(event.title === undefined ? {} : { title: event.title }),
        ...(event.arguments === undefined ? {} : { rawInput: event.arguments }),
        status: event.status,
        ...(event.content === undefined && event.file === undefined
          ? {}
          : {
              content: [
                ...(event.content ?? []).map((content) => ({
                  type: "content" as const,
                  content: content as acp.ContentBlock,
                })),
                ...fileContent(event.file),
              ],
            }),
      };
    case "usage":
      return {
        sessionUpdate: "usage_update",
        used: event.used,
        size: event.size,
        ...(event.cost === undefined ? {} : { cost: event.cost }),
      };
    case "state": {
      const stopReason = event.stopReason === undefined ? {} : idleStopReasons[event.stopReason];
      return event.state === "running"
        ? { sessionUpdate: "state_update", state: "running", ...stopReason }
        : { sessionUpdate: "state_update", state: "idle", ...stopReason };
    }
  }
}

function toDomainContent(content: readonly acp.ContentBlock[]): ContentBlock[] {
  return content.map((block) => structuredClone(block) as ContentBlock);
}

function assertPromptSupported(
  content: readonly acp.ContentBlock[],
  capabilities: CreateAcpAgentInput["promptCapabilities"],
): void {
  for (const block of content) {
    const supported =
      block.type === "text" ||
      block.type === "resource_link" ||
      (block.type === "image" && capabilities.image) ||
      (block.type === "audio" && capabilities.audio === true) ||
      (block.type === "resource" && capabilities.embeddedContext);
    if (!supported) {
      throw acp.RequestError.invalidParams(
        { contentType: block.type },
        `Prompt content type ${block.type} is not supported by this Agent`,
      );
    }
  }
}

function isPromptSupported(
  content: readonly acp.ContentBlock[],
  capabilities: CreateAcpAgentInput["promptCapabilities"],
): boolean {
  return content.every(
    (block) =>
      block.type === "text" ||
      block.type === "resource_link" ||
      (block.type === "image" && capabilities.image) ||
      (block.type === "audio" && capabilities.audio === true) ||
      (block.type === "resource" && capabilities.embeddedContext),
  );
}

function toClientMcpInputs(servers: readonly acp.McpServer[]): ClientMcpInput[] {
  return servers.map((server) => structuredClone(server) as ClientMcpInput);
}

async function mapError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof acp.RequestError) {
      throw error;
    }
    const failure = publicError(error, "admission");
    throw Object.assign(
      new acp.RequestError(failure.jsonRpcCode ?? -32020, failure.message, failure.data),
      { cause: error },
    );
  }
}
