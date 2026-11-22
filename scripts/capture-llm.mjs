#!/usr/bin/env node
/**
 * A model endpoint that records requests, for checking that CapySpark sends model
 * vendors the same HTTP requests as pi (docs/agent-runtime-design.md, "测试",
 * "厂商请求一致"; scripts/test-capyspark-requests.ts).
 *
 * It records every request (method, path, headers, parsed JSON body) and
 * answers with a minimal valid stream in the request's API, picked by path:
 *
 *   …/chat/completions               openai-completions    (Chat Completions SSE chunks)
 *   …/responses                      openai-responses      (Responses API SSE events)
 *   …/messages                       anthropic-messages    (Messages SSE events)
 *   …:streamGenerateContent?alt=sse  google-generative-ai  (Gemini SSE chunks)
 *
 * The script is a two-step conversation. A request that holds no tool result
 * gets a reply with a thinking block, a short text and one tool call (`ls`
 * with `{}` by default); a request that holds one gets a plain text reply.
 * So the second request carries an assistant tool call (with its thinking
 * signature) and a tool result. Ids and signatures are fixed, so two runs of
 * the same conversation produce comparable requests.
 *
 * In a test: `const capture = await startCaptureServer(); … capture.requests`.
 * Standalone (prints each request as one JSON line on stdout):
 *
 *   node scripts/capture-llm.mjs [--port 4020] [--tool bash --args '{"command":"ls"}']
 *
 * GET /__captured returns the requests so far, DELETE /__captured clears them.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** What the scripted model says (same for every API). */
export const SCRIPT = {
  thinking: "The user wants to see the files; listing them first.",
  note: "Let me look at the folder.",
  final: "The folder holds notes.txt.",
  /** Thinking signatures and ids: fixed, and valid base64 where an API needs it. */
  signature: "c2lnbmF0dXJlLTE=",
  callId: "call_capture_1",
};

const USAGE = { input: 120, output: 30 };

/** Which API a request path belongs to. */
export function apiOf(url) {
  const pathname = url.split("?")[0];
  if (pathname.endsWith("/chat/completions")) return "openai-completions";
  if (pathname.endsWith("/responses")) return "openai-responses";
  if (pathname.endsWith("/messages")) return "anthropic-messages";
  if (pathname.includes(":streamGenerateContent") || pathname.includes(":generateContent")) return "google-generative-ai";
  return null;
}

/** Whether the conversation in a request already holds a tool result (then the model answers in text). */
function hasToolResult(api, body) {
  switch (api) {
    case "openai-completions":
      return (body.messages ?? []).some((message) => message.role === "tool");
    case "openai-responses":
      return (body.input ?? []).some((item) => item.type === "function_call_output");
    case "anthropic-messages":
      return (body.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result"));
    case "google-generative-ai":
      return (body.contents ?? []).some((content) => (content.parts ?? []).some((part) => part.functionResponse));
    default:
      return false;
  }
}

// --- one stream per API -------------------------------------------------------------

function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) {
    res.write(event.event ? `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n` : `data: ${typeof event.data === "string" ? event.data : JSON.stringify(event.data)}\n\n`);
  }
  res.end();
}

function chatCompletions(res, model, tool) {
  const chunk = (delta, finish = null, extra = {}) => ({
    id: "chatcmpl-capture",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  });
  const usage = { prompt_tokens: USAGE.input, completion_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output };
  const events = [chunk({ role: "assistant", content: "" })];
  if (tool) {
    events.push(
      chunk({ reasoning_content: SCRIPT.thinking }),
      chunk({ content: SCRIPT.note }),
      chunk({ tool_calls: [{ index: 0, id: SCRIPT.callId, type: "function", function: { name: tool.name, arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(tool.args) } }] }),
      chunk({}, "tool_calls", { usage }),
    );
  } else {
    events.push(chunk({ content: SCRIPT.final }), chunk({}, "stop", { usage }));
  }
  sse(res, [...events.map((data) => ({ data })), { data: "[DONE]" }]);
}

function responses(res, model, tool) {
  const output = tool
    ? [
      { type: "reasoning", id: "rs_capture_1", summary: [{ type: "summary_text", text: SCRIPT.thinking }], encrypted_content: SCRIPT.signature },
      { type: "message", id: "msg_capture_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: SCRIPT.note, annotations: [] }] },
      { type: "function_call", id: "fc_capture_1", call_id: SCRIPT.callId, name: tool.name, arguments: JSON.stringify(tool.args), status: "completed" },
    ]
    : [{ type: "message", id: "msg_capture_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: SCRIPT.final, annotations: [] }] }];
  const response = (status, items) => ({
    id: tool ? "resp_capture_1" : "resp_capture_2",
    object: "response",
    created_at: 0,
    model,
    status,
    output: items,
    ...(status === "completed"
      ? { usage: { input_tokens: USAGE.input, output_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
      : {}),
  });
  const events = [{ type: "response.created", response: response("in_progress", []) }];
  output.forEach((item, index) => {
    if (item.type === "reasoning") {
      events.push(
        { type: "response.output_item.added", output_index: index, item: { ...item, summary: [], encrypted_content: undefined } },
        { type: "response.reasoning_summary_text.delta", output_index: index, item_id: item.id, summary_index: 0, delta: SCRIPT.thinking },
      );
    } else if (item.type === "message") {
      const text = item.content[0].text;
      events.push(
        { type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: index, item_id: item.id, content_index: 0, delta: text },
      );
    } else {
      events.push(
        { type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: index, item_id: item.id, delta: item.arguments },
        { type: "response.function_call_arguments.done", output_index: index, item_id: item.id, arguments: item.arguments },
      );
    }
    events.push({ type: "response.output_item.done", output_index: index, item });
  });
  events.push({ type: "response.completed", response: response("completed", output) });
  sse(res, events.map((data, index) => ({ event: data.type, data: { ...data, sequence_number: index } })));
}

function anthropicMessages(res, model, tool) {
  const events = [{
    type: "message_start",
    message: { id: tool ? "msg_capture_1" : "msg_capture_2", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: USAGE.input, output_tokens: 1 } },
  }];
  const block = (index, start, deltas) => {
    events.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
    events.push({ type: "content_block_stop", index });
  };
  if (tool) {
    block(0, { type: "thinking", thinking: "", signature: "" }, [
      { type: "thinking_delta", thinking: SCRIPT.thinking },
      { type: "signature_delta", signature: SCRIPT.signature },
    ]);
    block(1, { type: "text", text: "" }, [{ type: "text_delta", text: SCRIPT.note }]);
    block(2, { type: "tool_use", id: SCRIPT.callId, name: tool.name, input: {} }, [{ type: "input_json_delta", partial_json: JSON.stringify(tool.args) }]);
  } else {
    block(0, { type: "text", text: "" }, [{ type: "text_delta", text: SCRIPT.final }]);
  }
  events.push(
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: USAGE.output } },
    { type: "message_stop" },
  );
  sse(res, events.map((data) => ({ event: data.type, data })));
}

function gemini(res, model, tool) {
  const usageMetadata = { promptTokenCount: USAGE.input, candidatesTokenCount: USAGE.output, totalTokenCount: USAGE.input + USAGE.output };
  const chunk = (parts, finishReason) => ({
    candidates: [{ content: { role: "model", parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
    ...(finishReason ? { usageMetadata } : {}),
    modelVersion: model,
    responseId: tool ? "capture-1" : "capture-2",
  });
  const chunks = tool
    ? [
      chunk([{ text: SCRIPT.thinking, thought: true, thoughtSignature: SCRIPT.signature }]),
      chunk([{ text: SCRIPT.note }]),
      chunk([{ functionCall: { id: SCRIPT.callId, name: tool.name, args: tool.args } }], "STOP"),
    ]
    : [chunk([{ text: SCRIPT.final }], "STOP")];
  sse(res, chunks.map((data) => ({ data })));
}

const REPLIES = {
  "openai-completions": chatCompletions,
  "openai-responses": responses,
  "anthropic-messages": anthropicMessages,
  "google-generative-ai": gemini,
};

/** The model a request names (Gemini puts it in the path). */
function modelOf(api, url, body) {
  if (api === "google-generative-ai") return decodeURIComponent(url.match(/models\/([^:/?]+)/)?.[1] ?? "");
  return String(body.model ?? "");
}

// --- the server ---------------------------------------------------------------------

/**
 * Start the capture server on 127.0.0.1 (a free port unless `port` is given).
 * `tool` is the call the first reply makes; `onRequest` sees each recorded request.
 */
export async function startCaptureServer({ port = 0, tool = { name: "ls", args: {} }, onRequest } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url === "/__captured") {
        if (req.method === "DELETE") requests.splice(0);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(requests));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const api = apiOf(url);
      const record = { api, method: req.method, path: url, headers: { ...req.headers }, body };
      requests.push(record);
      onRequest?.(record);
      if (!api || req.method !== "POST" || !body || typeof body !== "object") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `not scripted: ${req.method} ${url}` } }));
        return;
      }
      REPLIES[api](res, modelOf(api, url, body), hasToolResult(api, body) ? null : tool);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://127.0.0.1:${actual}`,
    requests,
    reset: () => requests.splice(0),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

// --- standalone ---------------------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "4020" },
      tool: { type: "string", default: "ls" },
      args: { type: "string", default: "{}" },
    },
  });
  const capture = await startCaptureServer({
    port: Number(values.port),
    tool: { name: values.tool, args: JSON.parse(values.args) },
    onRequest: (record) => process.stdout.write(`${JSON.stringify(record)}\n`),
  });
  process.stderr.write(`[capture-llm] listening on ${capture.url}\n`);
}
