/**
 * `/agent` WebSocket endpoint: JSON messages between the chat UI and the
 * agent registry (see protocol.ts for the message shapes).
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer } from "ws";

import { isDesktopId } from "../desktop/config";
import { keepAlive } from "../desktop/heartbeat";
import { isAllowedOrigin } from "../desktop/origin";
import { isAgentId, parseTabInstanceId } from "./agent-config";
import type { AgentHub } from "./registry";
import {
  AGENT_WEBSOCKET_PATH,
  APPROVAL_MODES,
  type AgentCommand,
  type ClientMessage,
  type ReportTarget,
  KNOWLEDGE_REQUEST_TYPES,
  type KnowledgeRequest,
  type ServerMessage,
  type WorkspaceRequest,
} from "./protocol";
import { CLIP_LIMITS, isAudio } from "./audio";
import { VOICE_LANGUAGES, type VoiceLanguage } from "./voice";
import { isWorkspaceId } from "../workspace/workspace-config";
import { isKnowledgeId, KNOWLEDGE_LIMITS } from "../knowledge/knowledge-config";
import { isMemoryId, MEMORY_STATUSES, type MemoryStatus } from "../memory/memory-config";
import { isProfileEntryId, isProposalId, PROFILE_KINDS, PROFILE_VISIBILITIES, type ProfileKind, type ProfileVisibility } from "../profile/profile-config";
import { GROUP_LIMITS, isGroupId, isInstanceId } from "../group/group-config";
import { isDay } from "../usage/usage-config";
import { isBoardCardId } from "../tasks/board-types";
import { isTaskId } from "../tasks/task-config";

// Room for pasted screenshots and file uploads (25 MiB, base64-encoded).
const MAX_MESSAGE_BYTES = 36 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && isAgentId(value);
/** Agent commands and subscriptions may also address a member instance (`g-<group>-<agent>`). */
const isTarget = (value: unknown): value is string => isInstanceId(value);
const isRequestId = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 128;
/** pi-ai's and models.json's provider ids (e.g. "anthropic", "llama.cpp", "qwen-token-plan-cn"). */
const isProviderId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
/** MCP server names (pi-mcp's rule: letters, digits, `_` and `-`). */
const isMcpServerName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
/** An mcp.json entry from the settings page: an object of reasonable size; the model gateway validates it. */
const MAX_MCP_ENTRY_BYTES = 64 * 1024;

/**
 * Validate the shape of a browser message before it reaches the registry.
 * Profiles are only checked to be objects here; the registry validates them fully.
 */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  switch (data.type) {
    case "subscribe":
      return Array.isArray(data.agentIds) && data.agentIds.length <= 8 && data.agentIds.every(isTarget)
        ? { type: "subscribe", agentIds: data.agentIds as string[] }
        : null;
    case "create_agent":
      return isRequestId(data.requestId) && isObject(data.profile)
        ? { type: "create_agent", requestId: data.requestId as string, profile: data.profile as never }
        : null;
    case "update_agent":
      return isId(data.agentId) && isObject(data.profile)
        ? { type: "update_agent", agentId: data.agentId, profile: data.profile as never }
        : null;
    case "duplicate_agent":
      return isRequestId(data.requestId) && isId(data.agentId)
        ? { type: "duplicate_agent", requestId: data.requestId as string, agentId: data.agentId }
        : null;
    case "test_agent": {
      const options = data.options;
      if (options !== undefined && (!isObject(options) || (options.model !== undefined && typeof options.model !== "boolean"))) return null;
      return isRequestId(data.requestId) && isId(data.agentId)
        ? {
          type: "test_agent",
          requestId: data.requestId as string,
          agentId: data.agentId,
          ...(options ? { options: { model: (options as { model?: boolean }).model === true } } : {}),
        }
        : null;
    }
    case "cancel_agent_test":
      return isId(data.agentId) ? { type: "cancel_agent_test", agentId: data.agentId } : null;
    case "open_tab": {
      if (!isRequestId(data.requestId) || !isId(data.agentId)) return null;
      const base = { type: "open_tab", requestId: data.requestId as string, agentId: data.agentId } as const;
      if (data.sessionId === undefined) return base;
      return typeof data.sessionId === "string" && /^[0-9a-f-]{36}$/.test(data.sessionId) ? { ...base, sessionId: data.sessionId } : null;
    }
    case "close_tab":
      return isRequestId(data.requestId) && typeof data.instanceId === "string" && parseTabInstanceId(data.instanceId)
        ? { type: "close_tab", requestId: data.requestId as string, instanceId: data.instanceId }
        : null;
    case "memory_list":
    case "memory_edit":
    case "memory_set_status":
    case "memory_pin":
    case "memory_delete":
    case "memory_undo":
    case "memory_history":
    case "memory_read_version":
    case "memory_restore_version":
    case "memory_export":
    case "memory_clear": {
      if (!isRequestId(data.requestId) || !isTarget(data.agentId)) return null;
      const base = { requestId: data.requestId as string, agentId: data.agentId };
      const id = isMemoryId(data.id) ? data.id : null;
      const commit = typeof data.commit === "string" && /^[0-9a-f]{7,64}$/.test(data.commit) ? data.commit : null;
      const revision = Number.isInteger(data.revision) && (data.revision as number) > 0 ? (data.revision as number) : undefined;
      switch (data.type) {
        case "memory_list":
        case "memory_export":
        case "memory_clear":
          return { type: data.type, ...base };
        case "memory_edit":
          // The entry's fields are checked by the registry (checkEntryInput).
          if (!isObject(data.entry) || (data.id !== undefined && !id)) return null;
          return { type: "memory_edit", ...base, entry: data.entry as never, ...(id ? { id } : {}), ...(revision ? { revision } : {}) };
        case "memory_set_status":
          return id && MEMORY_STATUSES.includes(data.status as MemoryStatus)
            ? { type: "memory_set_status", ...base, id, status: data.status as MemoryStatus, ...(revision ? { revision } : {}) }
            : null;
        case "memory_pin":
          return id && typeof data.pinned === "boolean" ? { type: "memory_pin", ...base, id, pinned: data.pinned } : null;
        case "memory_delete":
          return id ? { type: "memory_delete", ...base, id } : null;
        case "memory_undo":
          return id && commit && revision ? { type: "memory_undo", ...base, id, commit, revision } : null;
        case "memory_history":
          return data.id === undefined ? { type: "memory_history", ...base } : id ? { type: "memory_history", ...base, id } : null;
        default:
          return id && commit ? { type: data.type, ...base, id, commit } : null;
      }
    }
    case "dream_list":
    case "dream_now":
    case "dream_stop":
    case "dream_undo":
    case "dream_seen": {
      if (!isRequestId(data.requestId) || !isTarget(data.agentId)) return null;
      const base = { requestId: data.requestId as string, agentId: data.agentId };
      const reportId = typeof data.reportId === "string" && /^\d{4}-\d{2}-\d{2}-\d{1,3}$/.test(data.reportId) ? data.reportId : null;
      switch (data.type) {
        case "dream_undo": {
          if (!reportId) return null;
          if (data.ids === undefined) return { type: "dream_undo", ...base, reportId };
          return Array.isArray(data.ids) && data.ids.length <= 200 && data.ids.every(isMemoryId)
            ? { type: "dream_undo", ...base, reportId, ids: data.ids as string[] }
            : null;
        }
        case "dream_seen":
          return reportId ? { type: "dream_seen", ...base, reportId } : null;
        default:
          return { type: data.type, ...base };
      }
    }
    case "profile_get":
    case "profile_set_basics":
    case "profile_edit_entry":
    case "profile_delete_entry":
    case "profile_accept":
    case "profile_merge":
    case "profile_reject":
    case "profile_history":
    case "profile_read_version":
    case "profile_restore_version":
    case "profile_export":
    case "memory_to_profile": {
      if (!isRequestId(data.requestId)) return null;
      const base = { requestId: data.requestId as string };
      const id = isProfileEntryId(data.id) ? data.id : null;
      const proposal = isProposalId(data.proposal) ? data.proposal : null;
      const revision = Number.isInteger(data.revision) && (data.revision as number) >= 0 ? (data.revision as number) : undefined;
      const commit = typeof data.commit === "string" && /^[0-9a-f]{7,64}$/.test(data.commit) ? data.commit : null;
      const file = typeof data.file === "string" && /^(profile\.json|entries\/p-[a-z0-9]{6}\.md)$/.test(data.file) ? data.file : null;
      // The fields of entries and basics are checked by the registry (checkProfileEntryInput, checkBasics).
      const entry = isObject(data.entry) ? (data.entry as never) : null;
      switch (data.type) {
        case "profile_get":
        case "profile_export":
          return { type: data.type, ...base };
        case "profile_set_basics":
          return isObject(data.basics) && revision !== undefined ? { type: "profile_set_basics", ...base, basics: data.basics as never, revision } : null;
        case "profile_edit_entry":
          if (!entry || (data.id !== undefined && !id)) return null;
          return { type: "profile_edit_entry", ...base, entry, ...(id ? { id } : {}), ...(revision !== undefined ? { revision } : {}) };
        case "profile_delete_entry":
          return id ? { type: "profile_delete_entry", ...base, id, ...(revision !== undefined ? { revision } : {}) } : null;
        case "profile_accept":
          return proposal && entry ? { type: "profile_accept", ...base, proposal, entry, ...(revision !== undefined ? { revision } : {}) } : null;
        case "profile_merge":
          return proposal && entry && isProfileEntryId(data.into) && revision !== undefined
            ? { type: "profile_merge", ...base, proposal, into: data.into, entry, revision }
            : null;
        case "profile_reject":
          return proposal ? { type: "profile_reject", ...base, proposal } : null;
        case "profile_history":
          return data.file === undefined ? { type: "profile_history", ...base } : file ? { type: "profile_history", ...base, file } : null;
        case "profile_read_version":
        case "profile_restore_version":
          return file && commit ? { type: data.type, ...base, file, commit } : null;
        case "memory_to_profile":
          return isTarget(data.agentId) && isMemoryId(data.id) && revision !== undefined
            && PROFILE_KINDS.includes(data.kind as ProfileKind) && PROFILE_VISIBILITIES.includes(data.visibility as ProfileVisibility)
            ? {
              type: "memory_to_profile", ...base, agentId: data.agentId, id: data.id, revision,
              kind: data.kind as ProfileKind, visibility: data.visibility as ProfileVisibility,
            }
            : null;
        default:
          return null;
      }
    }
    case "list_sessions":
    case "search_sessions":
    case "open_session":
    case "rename_session":
    case "delete_session": {
      if (!isRequestId(data.requestId) || !isTarget(data.agentId)) return null;
      const base = { requestId: data.requestId as string, agentId: data.agentId };
      const sessionId = typeof data.sessionId === "string" && /^[0-9a-f-]{36}$/.test(data.sessionId) ? data.sessionId : null;
      switch (data.type) {
        case "list_sessions":
          return { type: "list_sessions", ...base };
        case "search_sessions":
          return typeof data.query === "string" && data.query.length <= 200 ? { type: "search_sessions", ...base, query: data.query } : null;
        case "rename_session":
          return sessionId && typeof data.title === "string" && data.title.length <= 200 ? { type: "rename_session", ...base, sessionId, title: data.title } : null;
        default:
          return sessionId ? { type: data.type, ...base, sessionId } : null;
      }
    }
    case "create_task":
      return isRequestId(data.requestId) && isObject(data.task)
        ? { type: "create_task", requestId: data.requestId as string, task: data.task as never }
        : null;
    case "update_task":
      return isRequestId(data.requestId) && isTaskId(data.taskId) && isObject(data.task)
        ? { type: "update_task", requestId: data.requestId as string, taskId: data.taskId, task: data.task as never }
        : null;
    case "run_task": {
      if (!isRequestId(data.requestId) || !isTaskId(data.taskId)) return null;
      const request = { type: "run_task", requestId: data.requestId as string, taskId: data.taskId } as const;
      if (data.cardId === undefined) return request;
      return isBoardCardId(data.cardId) ? { ...request, cardId: data.cardId } : null;
    }
    case "create_board_card": {
      const card = data.card;
      if (!isRequestId(data.requestId) || !isObject(card)) return null;
      const { title, description, taskId } = card;
      return typeof title === "string" && typeof description === "string" && isTaskId(taskId)
        ? { type: "create_board_card", requestId: data.requestId as string, card: { title, description, taskId } }
        : null;
    }
    case "review_board_card":
    case "board_card_runs":
      return isRequestId(data.requestId) && isBoardCardId(data.cardId)
        ? { type: data.type, requestId: data.requestId as string, cardId: data.cardId }
        : null;
    case "delete_task":
    case "stop_task":
    case "task_runs":
    case "regenerate_task_token":
      return isRequestId(data.requestId) && isTaskId(data.taskId)
        ? { type: data.type, requestId: data.requestId as string, taskId: data.taskId }
        : null;
    case "run_report":
    case "export_run_report":
    case "share_run_report": {
      if (!isRequestId(data.requestId)) return null;
      const target = parseReportTarget(data.target);
      if (!target) return null;
      const base = { requestId: data.requestId as string, target };
      if (data.type === "run_report") return { type: "run_report", ...base };
      if (data.type === "export_run_report") {
        return data.format === "html" || data.format === "markdown" ? { type: "export_run_report", ...base, format: data.format } : null;
      }
      return Number.isInteger(data.days) && (data.days as number) >= 1 && (data.days as number) <= 365
        ? { type: "share_run_report", ...base, days: data.days as number }
        : null;
    }
    case "list_shares":
      return isRequestId(data.requestId) ? { type: "list_shares", requestId: data.requestId as string } : null;
    case "delete_share":
      return isRequestId(data.requestId) && typeof data.id === "string" && /^[A-Za-z0-9_-]{24}$/.test(data.id)
        ? { type: "delete_share", requestId: data.requestId as string, id: data.id }
        : null;
    case "browser_gate":
      return isRequestId(data.requestId) && isId(data.agentId) && (data.op === "login" || data.op === "login_done")
        ? { type: "browser_gate", requestId: data.requestId as string, agentId: data.agentId, op: data.op }
        : null;
    case "usage_report":
      return isRequestId(data.requestId) && isDay(data.from) && isDay(data.to)
        ? { type: "usage_report", requestId: data.requestId as string, from: data.from, to: data.to }
        : null;
    case "delete_agent":
      if (data.deleteWorkspace !== undefined && typeof data.deleteWorkspace !== "boolean") return null;
      return isId(data.agentId)
        ? { type: "delete_agent", agentId: data.agentId, ...(data.deleteWorkspace ? { deleteWorkspace: true } : {}) }
        : null;
    case "take_over":
    case "hand_back": {
      if (data.desktopId !== undefined && !isId(data.desktopId)) return null;
      const desktop = data.desktopId === undefined ? {} : { desktopId: data.desktopId as string };
      return data.type === "take_over"
        ? { type: "take_over", ...desktop }
        : { type: "hand_back", note: typeof data.note === "string" ? data.note : undefined, ...desktop };
    }
    case "get_skill":
    case "delete_skill":
      return isRequestId(data.requestId) && typeof data.name === "string" && data.name.length <= 64
        ? { type: data.type, requestId: data.requestId as string, name: data.name }
        : null;
    case "save_skill": {
      const skill = data.skill;
      if (!isRequestId(data.requestId) || !isObject(skill)) return null;
      if (![skill.name, skill.description, skill.body].every((value) => typeof value === "string")) return null;
      if (data.previousName !== undefined && typeof data.previousName !== "string") return null;
      return {
        type: "save_skill",
        requestId: data.requestId as string,
        skill: { name: skill.name as string, description: skill.description as string, body: skill.body as string },
        ...(data.previousName !== undefined ? { previousName: data.previousName as string } : {}),
      };
    }
    case "upload_skill":
      return isRequestId(data.requestId) && typeof data.filename === "string" && data.filename.length <= 256
        && typeof data.data === "string"
        ? { type: "upload_skill", requestId: data.requestId as string, filename: data.filename, data: data.data }
        : null;
    case "create_workspace":
    case "attach_workspace":
    case "update_workspace":
    case "delete_workspace":
    case "browse_roots":
    case "list_dir":
    case "read_file":
    case "upload_file":
    case "download_file":
    case "make_dir":
    case "move_path":
    case "delete_path":
    case "file_history":
    case "read_version":
    case "restore_file":
    case "undo_run":
    case "undo_check":
      return parseWorkspaceRequest(data);
    case "create_knowledge":
    case "update_knowledge":
    case "delete_knowledge":
    case "import_knowledge":
    case "export_knowledge":
    case "set_knowledge_identity":
    case "kb_overview":
    case "kb_validate":
    case "kb_list_dir":
    case "kb_concept":
    case "kb_read_file":
    case "kb_read_source":
    case "kb_save_concept":
    case "kb_verify":
    case "kb_set_review":
    case "kb_compute":
    case "kb_graph":
    case "kb_data_sources":
    case "kb_set_data_source":
    case "kb_write_file":
    case "kb_upload":
    case "kb_make_dir":
    case "kb_move":
    case "kb_delete_path":
    case "kb_download":
    case "kb_history":
    case "kb_read_version":
    case "kb_restore":
      return parseKnowledgeRequest(data);
    case "create_group":
      if (data.newMembers !== undefined
        && (!Array.isArray(data.newMembers) || data.newMembers.length > GROUP_LIMITS.members || !data.newMembers.every(isObject))) return null;
      return isRequestId(data.requestId) && isObject(data.group)
        ? {
          type: "create_group",
          requestId: data.requestId as string,
          group: data.group as never,
          ...(Array.isArray(data.newMembers) && data.newMembers.length ? { newMembers: data.newMembers as never } : {}),
        }
        : null;
    case "update_group":
      return isRequestId(data.requestId) && isGroupId(data.groupId) && isObject(data.group)
        ? { type: "update_group", requestId: data.requestId as string, groupId: data.groupId, group: data.group as never }
        : null;
    case "delete_group":
      return isRequestId(data.requestId) && isGroupId(data.groupId) && (data.deleteWorkspace === undefined || typeof data.deleteWorkspace === "boolean")
        ? { type: "delete_group", requestId: data.requestId as string, groupId: data.groupId, ...(data.deleteWorkspace ? { deleteWorkspace: true } : {}) }
        : null;
    case "subscribe_group":
      return data.groupId === null || isGroupId(data.groupId) ? { type: "subscribe_group", groupId: data.groupId as string | null } : null;
    case "group_post":
      return isGroupId(data.groupId) && typeof data.text === "string" && validImages(data.images)
        ? { type: "group_post", groupId: data.groupId, text: data.text, ...(data.images ? { images: data.images as never } : {}) }
        : null;
    case "group_stop":
      return isGroupId(data.groupId) ? { type: "group_stop", groupId: data.groupId } : null;
    case "group_new_topic":
      return isRequestId(data.requestId) && isGroupId(data.groupId)
        ? { type: "group_new_topic", requestId: data.requestId as string, groupId: data.groupId }
        : null;
    case "load_group_history":
      return isRequestId(data.requestId) && isGroupId(data.groupId) && Number.isInteger(data.before) && (data.before as number) > 0
        ? { type: "load_group_history", requestId: data.requestId as string, groupId: data.groupId, before: data.before as number }
        : null;
    case "list_providers":
      return isRequestId(data.requestId) ? { type: "list_providers", requestId: data.requestId as string } : null;
    case "provider_login":
      return isRequestId(data.requestId) && isRequestId(data.loginId) && isProviderId(data.providerId)
        && (data.authType === "api_key" || data.authType === "oauth")
        ? { type: "provider_login", requestId: data.requestId as string, loginId: data.loginId as string, providerId: data.providerId, authType: data.authType }
        : null;
    case "provider_login_answer":
      return isRequestId(data.loginId) && isRequestId(data.promptId) && typeof data.value === "string" && data.value.length <= 64 * 1024
        ? { type: "provider_login_answer", loginId: data.loginId as string, promptId: data.promptId as string, value: data.value }
        : null;
    case "provider_login_cancel":
      return isRequestId(data.loginId) ? { type: "provider_login_cancel", loginId: data.loginId as string } : null;
    case "provider_logout":
      return isRequestId(data.requestId) && isProviderId(data.providerId)
        ? { type: "provider_logout", requestId: data.requestId as string, providerId: data.providerId }
        : null;
    case "list_mcp_servers":
      return isRequestId(data.requestId) ? { type: "list_mcp_servers", requestId: data.requestId as string } : null;
    case "get_voice":
      return isRequestId(data.requestId) ? { type: "get_voice", requestId: data.requestId as string } : null;
    case "save_voice":
      // Checked in full by normalizeVoiceSettings.
      return isRequestId(data.requestId) && isObject(data.settings) ? { type: "save_voice", requestId: data.requestId as string, settings: data.settings as never } : null;
    case "transcribe": {
      if (!isRequestId(data.requestId) || typeof data.data !== "string" || !data.data) return null;
      const model = data.model;
      if (model !== undefined && !(isObject(model) && typeof model.provider === "string" && typeof model.id === "string")) return null;
      if (data.language !== undefined && !VOICE_LANGUAGES.some((item) => item.value === data.language)) return null;
      return {
        type: "transcribe",
        requestId: data.requestId as string,
        data: data.data,
        ...(model ? { model: { provider: model.provider as string, id: model.id as string } } : {}),
        ...(data.language !== undefined ? { language: data.language as VoiceLanguage } : {}),
      };
    }
    case "save_mcp_server":
      if (!isRequestId(data.requestId) || !isMcpServerName(data.name)) return null;
      if (data.entry !== null && (!isObject(data.entry) || JSON.stringify(data.entry).length > MAX_MCP_ENTRY_BYTES)) return null;
      return { type: "save_mcp_server", requestId: data.requestId as string, name: data.name, entry: data.entry as Record<string, unknown> | null };
    case "mcp_login":
      return isRequestId(data.requestId) && isRequestId(data.loginId) && isMcpServerName(data.server)
        ? { type: "mcp_login", requestId: data.requestId as string, loginId: data.loginId as string, server: data.server }
        : null;
    case "mcp_logout":
    case "test_mcp_server":
      return isRequestId(data.requestId) && isMcpServerName(data.server)
        ? { type: data.type, requestId: data.requestId as string, server: data.server }
        : null;
    case "watch_desktop":
      return data.desktopId === null || (typeof data.desktopId === "string" && isDesktopId(data.desktopId))
        ? { type: "watch_desktop", desktopId: data.desktopId }
        : null;
  }
  if (data.agentId !== undefined && !isTarget(data.agentId)) return null;
  const command = parseAgentCommand(data);
  return command && (data.agentId === undefined ? command : { ...command, agentId: data.agentId as string });
}

/** Which run a report is about: an agent's (instance's) session and entry, or a task's run. */
function parseReportTarget(value: unknown): ReportTarget | null {
  if (!isObject(value)) return null;
  const uuid = (item: unknown) => typeof item === "string" && /^[0-9a-f-]{36}$/.test(item);
  const entry = (item: unknown) => typeof item === "string" && item.length > 0 && item.length <= 128;
  if (value.taskId !== undefined) {
    return typeof value.taskId === "string" && /^[0-9a-f]{8}$/.test(value.taskId) && typeof value.runId === "string" && /^[0-9a-z-]{1,40}$/.test(value.runId)
      ? { taskId: value.taskId, runId: value.runId }
      : null;
  }
  if (!isTarget(value.agentId)) return null;
  if (value.sessionId !== undefined && !uuid(value.sessionId)) return null;
  if (value.entryId !== undefined && !entry(value.entryId)) return null;
  return {
    agentId: value.agentId,
    ...(value.sessionId !== undefined ? { sessionId: value.sessionId as string } : {}),
    ...(value.entryId !== undefined ? { entryId: value.entryId as string } : {}),
  };
}

/** Pasted images: at most a few, of the types models accept. */
function validImages(images: unknown): boolean {
  if (images === undefined) return true;
  if (!Array.isArray(images) || images.length > 8) return false;
  return images.every((image) => image?.type === "image" && typeof image.data === "string"
    && /^image\/(png|jpeg|gif|webp)$/.test(image.mimeType));
}

/** A voice message's recordings: base64 WAV, within one message's limits. */
function validAudio(audio: unknown): boolean {
  if (audio === undefined) return true;
  if (!Array.isArray(audio) || audio.length > CLIP_LIMITS.count) return false;
  if (!audio.every((clip) => isAudio(clip) && clip.mimeType === "audio/wav" && typeof clip.data === "string" && clip.data.startsWith("UklGR") && /^[A-Za-z0-9+/]+={0,2}$/.test(clip.data))) return false;
  return audio.reduce((sum, clip) => sum + clip.data.length, 0) <= CLIP_LIMITS.base64;
}

/** Workspace requests: field types only; the workspace manager checks names, paths and ids. */
function parseWorkspaceRequest(data: Record<string, unknown>): WorkspaceRequest | null {
  if (!isRequestId(data.requestId)) return null;
  const text = (key: string, max = 4096, optional = false) =>
    data[key] === undefined ? optional : typeof data[key] === "string" && (data[key] as string).length <= max;
  const workspace = isWorkspaceId(data.workspaceId);
  const ok = (() => {
    switch (data.type) {
      case "create_workspace":
        return text("name", 200) && text("description", 1000, true);
      case "attach_workspace":
        return text("path") && text("name", 200, true) && text("description", 1000, true);
      case "update_workspace":
        return workspace && text("name", 200, true) && text("description", 1000, true)
          && (data.snapshots === undefined || typeof data.snapshots === "boolean")
          && (data.keepDays === undefined || (Number.isInteger(data.keepDays) && (data.keepDays as number) >= 0));
      case "delete_workspace":
        return workspace;
      case "browse_roots":
        return text("path", 4096, true);
      case "list_dir":
      case "read_file":
      case "download_file":
      case "delete_path":
        return workspace && text("path");
      case "upload_file":
        return workspace && text("path") && text("name", 255) && typeof data.data === "string"
          && (data.overwrite === undefined || typeof data.overwrite === "boolean")
          && (data.unique === undefined || typeof data.unique === "boolean");
      case "make_dir":
        return workspace && text("path") && text("name", 255);
      case "move_path":
        return workspace && text("from") && text("to");
      case "file_history":
        return workspace && text("path", 4096, true);
      case "read_version":
      case "restore_file":
        return workspace && text("path") && typeof data.commit === "string" && /^[0-9a-f]{7,64}$/.test(data.commit);
      case "undo_run":
      case "undo_check":
        return workspace && typeof data.commit === "string" && /^[0-9a-f]{7,64}$/.test(data.commit);
      default:
        return false;
    }
  })();
  return ok ? (data as unknown as WorkspaceRequest) : null;
}

const optionalText = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.length <= max);

/** The concept form's fields: shapes only (lib/knowledge/store.ts checks the values). */
function isConceptInput(value: unknown): boolean {
  if (!isObject(value)) return false;
  const tags = value.tags;
  const sources = value.sources;
  return typeof value.path === "string" && value.path.length <= 4096 && typeof value.type === "string" && value.type.length <= 200
    && optionalText(value.title, 1000) && optionalText(value.description, 4000) && optionalText(value.resource, 4096)
    && (value.status === undefined || value.status === "draft" || value.status === "stable" || value.status === "deprecated")
    && optionalText(value.supersededBy, 4096)
    && (tags === undefined || (Array.isArray(tags) && tags.length <= KNOWLEDGE_LIMITS.tags && tags.every((tag) => typeof tag === "string" && tag.length <= 200)))
    && (sources === undefined || (Array.isArray(sources) && sources.length <= KNOWLEDGE_LIMITS.sources && sources.every((source) => isObject(source)
      && typeof source.resource === "string" && source.resource.length <= 4096 && optionalText(source.id, 200) && optionalText(source.title, 1000)
      && optionalText(source.author, 200) && optionalText(source.lastModified, 100)
      && (source.usageCount === undefined || (typeof source.usageCount === "number" && Number.isFinite(source.usageCount))))))
    && (value.computation === undefined || isComputationInput(value.computation))
    && typeof value.body === "string";
}

function isComputationInput(value: unknown): boolean {
  if (!isObject(value)) return false;
  return typeof value.runtime === "string" && value.runtime.length <= 64 && optionalText(value.database, 4096)
    && (value.attester === "builtin" || value.attester === "keep")
    && Array.isArray(value.parameters) && value.parameters.length <= 64
    && value.parameters.every((parameter) => isObject(parameter) && typeof parameter.name === "string" && parameter.name.length <= 100
      && typeof parameter.type === "string" && parameter.type.length <= 64 && typeof parameter.required === "boolean");
}

function parseKnowledgeRequest(data: Record<string, unknown>): KnowledgeRequest | null {
  if (!isRequestId(data.requestId) || !(KNOWLEDGE_REQUEST_TYPES as readonly unknown[]).includes(data.type)) return null;
  const text = (key: string, max = 4096, optional = false) =>
    data[key] === undefined ? optional : typeof data[key] === "string" && (data[key] as string).length <= max;
  const flag = (key: string) => data[key] === undefined || typeof data[key] === "boolean";
  const base = isKnowledgeId(data.knowledgeId);
  const commit = typeof data.commit === "string" && /^[0-9a-f]{7,64}$/.test(data.commit);
  const ok = (() => {
    switch (data.type) {
      case "create_knowledge":
        return text("name", 200) && text("description", 4000, true) && text("license", 200, true) && text("id", 64, true);
      case "update_knowledge": {
        const settings = data.settings;
        return base && text("name", 200, true) && text("description", 4000, true) && text("license", 200, true)
          && (settings === undefined || (isObject(settings) && ["trustDeclared", "autoIndex", "autoLog"].every((key) => settings[key] === undefined || typeof settings[key] === "boolean")
            && (settings.keepDays === undefined || (Number.isInteger(settings.keepDays) && (settings.keepDays as number) >= 0))));
      }
      case "delete_knowledge":
      case "export_knowledge":
      case "kb_graph":
      case "kb_overview":
      case "kb_validate":
        return base;
      case "import_knowledge":
        return text("filename", 255) && typeof data.data === "string" && (data.into === undefined || isKnowledgeId(data.into))
          && text("name", 200, true) && flag("overwrite") && flag("trustDeclared");
      case "set_knowledge_identity":
        return text("identity", 200);
      case "kb_list_dir":
      case "kb_concept":
      case "kb_read_file":
      case "kb_read_source":
      case "kb_delete_path":
      case "kb_download":
        return base && text("path");
      case "kb_save_concept":
        return base && isConceptInput(data.concept) && text("previousPath", 4096, true) && flag("leaveStub") && flag("create") && flag("verify");
      case "kb_verify":
        return base && text("path");
      case "kb_compute":
        return base && text("path") && (data.params === undefined || (isObject(data.params) && Object.keys(data.params).length <= 64
          && Object.values(data.params).every((value) => value === null || ["string", "number", "boolean"].includes(typeof value))));
      case "kb_data_sources":
        return true;
      case "kb_set_data_source":
        return text("name", 64) && (data.path === null || text("path", 4096));
      case "kb_set_review":
        return base && text("path") && (data.staleAfter === null || (typeof data.staleAfter === "string" && data.staleAfter.length <= 64));
      case "kb_write_file":
        return base && text("path") && typeof data.text === "string";
      case "kb_upload":
        return base && text("path") && text("name", 255) && typeof data.data === "string" && flag("asReference");
      case "kb_make_dir":
        return base && text("path") && text("name", 255);
      case "kb_move":
        return base && text("from") && text("to");
      case "kb_history":
        return base && text("path", 4096, true);
      case "kb_read_version":
      case "kb_restore":
        return base && text("path") && commit;
      default:
        return false;
    }
  })();
  return ok ? (data as unknown as KnowledgeRequest) : null;
}

/** One agent's command, without its agentId. */
function parseAgentCommand(data: Record<string, unknown>): AgentCommand | null {
  const str = (value: unknown) => typeof value === "string";
  switch (data.type) {
    case "prompt":
      if (!str(data.text)) return null;
      if (data.behavior !== undefined && data.behavior !== "steer" && data.behavior !== "followUp") return null;
      if (!validImages(data.images) || !validAudio(data.audio)) return null;
      return data as AgentCommand;
    case "abort":
    case "restart":
    case "new_session":
      return { type: data.type };
    case "set_model":
      return str(data.provider) && str(data.id) ? (data as AgentCommand) : null;
    case "set_approval_mode":
      return APPROVAL_MODES.includes(data.mode as never) ? (data as AgentCommand) : null;
    case "set_api_key":
      return str(data.provider) && str(data.key) ? (data as AgentCommand) : null;
    case "set_custom_provider": {
      if (!data.config || typeof data.config !== "object" || Array.isArray(data.config)) return null;
      const config = data.config as Record<string, unknown>;
      if (![config.provider, config.baseUrl, config.api, config.modelId, config.key].every(str)) return null;
      if (typeof config.supportsImages !== "boolean" || typeof config.noAuth !== "boolean") return null;
      if (config.supportsAudio !== undefined && typeof config.supportsAudio !== "boolean") return null;
      if (typeof config.contextWindow !== "number" || typeof config.maxTokens !== "number") return null;
      return data as AgentCommand;
    }
    case "load_history":
      return typeof data.requestId === "string" && data.requestId.length > 0 && data.requestId.length <= 128
        && typeof data.epoch === "string" && data.epoch.length > 0 && data.epoch.length <= 128
        && (data.cursor === undefined || (typeof data.cursor === "string" && data.cursor.length <= 4096))
        ? data as AgentCommand : null;
    case "ui_response":
      if (data.sudoSignature !== undefined && (typeof data.sudoSignature !== "string" || data.sudoSignature.length > 128)) return null;
      return str(data.id) ? (data as AgentCommand) : null;
    default:
      return null;
  }
}

export function createAgentSocket(
  hub: AgentHub,
  { allowedOrigins = [], log = () => {} }: { allowedOrigins?: string[]; log?: (m: string) => void } = {},
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const stopHeartbeat = keepAlive(wss);

  wss.on("connection", (ws) => {
    let snapshotAllowance = 0;
    const client = {
      send(message: ServerMessage) {
        if (ws.readyState !== ws.OPEN) return;
        const buffered = ws.bufferedAmount;
        if (buffered <= MAX_BUFFERED_BYTES) snapshotAllowance = 0;
        if (buffered > MAX_BUFFERED_BYTES + snapshotAllowance) {
          // Stop queuing for a stalled tab. Let the queued frame drain before
          // closing; reconnect supplies a fresh snapshot without losing the run.
          log("agent client is too slow; reconnecting with a fresh snapshot");
          ws.close(1013, "Client too slow; reconnect for the latest state");
          return;
        }
        const payload = JSON.stringify(message);
        // A history or board snapshot may itself exceed the streaming watermark. Give
        // one in-flight snapshot extra room so its next small delta does not
        // force a reconnect loop. Further snapshots cannot add more allowance;
        // release it once the socket drains back to the normal watermark.
        // The check happens before sending, so one final frame may exceed it.
        if ((message.type === "snapshot" || message.type === "board_cards") && snapshotAllowance === 0) {
          snapshotAllowance = Buffer.byteLength(payload);
        }
        ws.send(payload);
      },
    };
    const remove = hub.addClient(client);
    ws.on("close", remove);
    ws.on("error", remove);
    ws.on("message", (data) => {
      const message = parseClientMessage(data.toString());
      if (!message) {
        client.send({ type: "error", message: "无效的消息。" });
        return;
      }
      hub.handle(message, client).catch((err: Error) => {
        log(`agent command "${message.type}" failed: ${err.message}`);
        client.send({ type: "error", message: err.message });
      });
    });
  });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!isAllowedOrigin(req.headers.origin, req.headers.host, allowedOrigins)) {
      log(`rejected agent connection from origin ${req.headers.origin}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  }

  return {
    path: AGENT_WEBSOCKET_PATH,
    handleUpgrade,
    close: () => {
      stopHeartbeat();
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
