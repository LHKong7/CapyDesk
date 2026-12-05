"use client";

import { Loader2, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { Button, Field, inputClass } from "@/components/agents/agent-settings";
import type { AgentsConnection } from "@/components/use-agents";
import type { ConceptDetail } from "@/lib/knowledge/bundle";
import { COMMON_TYPES, type ConceptInput, type SourceInput } from "@/lib/knowledge/knowledge-config";

/** The concept form's state: everything as typed. */
interface Draft {
  path: string;
  type: string;
  title: string;
  description: string;
  resource: string;
  tags: string;
  status: "stable" | "draft" | "deprecated";
  supersededBy: string;
  sources: { id: string; resource: string; title: string; author: string; lastModified: string; usageCount?: number }[];
  /** For an Attested Computation. */
  runtime: string;
  database: string;
  parameters: { name: string; type: string; required: boolean }[];
  /** Use CapyDesk's attester; otherwise keep the file's `attester`. */
  builtinAttester: boolean;
  /** The file's `attester.resource`, shown when it isn't CapyDesk's. */
  attesterFile: string;
  body: string;
}

const ATTESTED = "Attested Computation";
const BUILTIN_ATTESTER = "/references/attesters/capydesk-sql.py";
const COMPUTATION_TEMPLATE = "\n\n# Computation\n\n```sql\nSELECT SUM(amount) AS total\nFROM orders\nWHERE year = :year\n```\n";

const text = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** A concept as the form edits it (fields the form doesn't hold stay in the file untouched). */
export function draftOf(detail: ConceptDetail): Draft {
  const fm = detail.frontmatter;
  const tags = Array.isArray(fm.tags) ? fm.tags.map(text) : text(fm.tags) ? [text(fm.tags)] : [];
  const sources = (Array.isArray(fm.sources) ? fm.sources : fm.sources ? [fm.sources] : [])
    .filter((source): source is Record<string, unknown> => typeof source === "object" && source !== null)
    .map((source) => ({
      id: text(source.id),
      resource: text(source.resource),
      title: text(source.title),
      author: text(source.author),
      lastModified: text(source.last_modified),
      ...(typeof source.usage_count === "number" ? { usageCount: source.usage_count } : {}),
    }));
  const status = fm.status === "draft" || fm.status === "deprecated" ? fm.status : "stable";
  const parameters = (Array.isArray(fm.parameters) ? fm.parameters : [])
    .filter((parameter): parameter is Record<string, unknown> => typeof parameter === "object" && parameter !== null)
    .map((parameter) => ({ name: text(parameter.name), type: text(parameter.type) || "string", required: parameter.required === true }));
  const attesterFile = typeof fm.attester === "object" && fm.attester !== null ? text((fm.attester as Record<string, unknown>).resource) : "";
  return {
    runtime: text(fm.runtime),
    database: text(fm["x-capydesk-database"]),
    parameters,
    builtinAttester: !attesterFile || attesterFile === BUILTIN_ATTESTER,
    attesterFile,
    path: detail.summary.path,
    type: detail.summary.type,
    title: text(fm.title),
    description: text(fm.description),
    resource: text(fm.resource),
    tags: tags.join(", "),
    status,
    supersededBy: text(fm.superseded_by),
    sources,
    body: detail.body.replace(/^\n+/, ""),
  };
}

export function newDraft(folder: string): Draft {
  return {
    path: folder ? `${folder}/` : "",
    type: "",
    title: "",
    description: "",
    resource: "",
    tags: "",
    status: "stable",
    supersededBy: "",
    sources: [],
    runtime: "sqlite",
    database: "",
    parameters: [],
    builtinAttester: true,
    attesterFile: "",
    body: "",
  };
}

function inputOf(draft: Draft): ConceptInput {
  const sources: SourceInput[] = draft.sources
    .filter((source) => source.resource.trim())
    .map((source) => ({
      ...(source.id.trim() ? { id: source.id.trim() } : {}),
      resource: source.resource.trim(),
      ...(source.title.trim() ? { title: source.title.trim() } : {}),
      ...(source.author.trim() ? { author: source.author.trim() } : {}),
      ...(source.usageCount !== undefined ? { usageCount: source.usageCount } : {}),
      ...(source.lastModified.trim() ? { lastModified: source.lastModified.trim() } : {}),
    }));
  return {
    path: draft.path.trim(),
    type: draft.type.trim(),
    ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    ...(draft.resource.trim() ? { resource: draft.resource.trim() } : {}),
    tags: draft.tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
    status: draft.status,
    ...(draft.status === "deprecated" && draft.supersededBy.trim() ? { supersededBy: draft.supersededBy.trim() } : {}),
    sources,
    ...(draft.type.trim() === ATTESTED ? {
      computation: {
        runtime: draft.runtime.trim(),
        ...(draft.database.trim() ? { database: draft.database.trim() } : {}),
        parameters: draft.parameters.filter((parameter) => parameter.name.trim()),
        attester: draft.builtinAttester ? "builtin" as const : "keep" as const,
      },
    } : {}),
    body: draft.body,
  };
}

/** The user's OKF identity, asked for before their first edit. */
export function IdentityField({ request, onSaved }: { request: AgentsConnection["request"]; onSaved?: (identity: string) => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const { identity } = await request<{ identity: string }>({ type: "set_knowledge_identity", identity: value });
      onSaved?.(identity);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1.5 rounded-lg border border-amber-400/30 bg-amber-400/5 p-3">
      <div className="text-xs text-amber-100">
        先设置你的 OKF 身份：你写的内容会记在这个名字下（<code>generated.by</code>），以后确认内容也用它。只能用字母、数字等，不能有空格。
      </div>
      <div className="flex gap-2">
        <input className={`${inputClass} font-mono`} placeholder="human:你的名字" value={value} onChange={(e) => setValue(e.target.value)} />
        <Button primary disabled={busy || !value.trim()} onClick={() => void save()}>保存</Button>
      </div>
      {error && <div className="text-xs text-red-300">{error}</div>}
    </div>
  );
}

/** Create or edit a concept: its frontmatter fields, sources and text. */
export function ConceptEditor({ knowledgeId, initial, editing, types, identity, request, onSaved, onCancel }: {
  knowledgeId: string;
  initial: Draft;
  /** The concept's current path, when editing an existing one. */
  editing?: string;
  /** Types the knowledge base already uses. */
  types: string[];
  identity: string | null;
  request: AgentsConnection["request"];
  onSaved: (path: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [leaveStub, setLeaveStub] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [haveIdentity, setHaveIdentity] = useState(Boolean(identity));
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  const setSource = (index: number, patch: Partial<Draft["sources"][number]>) =>
    set({ sources: draft.sources.map((source, i) => (i === index ? { ...source, ...patch } : source)) });
  const moved = editing !== undefined && draft.path.trim().replace(/^\/+/, "") !== editing;
  const typeChoices = [...new Set([...types, ...COMMON_TYPES, ATTESTED])];
  const setParameter = (index: number, patch: Partial<Draft["parameters"][number]>) =>
    set({ parameters: draft.parameters.map((parameter, i) => (i === index ? { ...parameter, ...patch } : parameter)) });

  const save = async (verify = false) => {
    setBusy(true);
    setError(null);
    try {
      const result = await request<{ path: string }>({
        type: "kb_save_concept",
        knowledgeId,
        concept: inputOf(draft),
        ...(editing === undefined ? { create: true } : moved ? { previousPath: editing, leaveStub } : {}),
        ...(verify ? { verify: true } : {}),
      });
      onSaved(result.path);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 p-4 text-sm">
      <h3 className="font-semibold text-zinc-100">{editing === undefined ? "新建概念" : `编辑 ${editing}`}</h3>
      {!haveIdentity && <IdentityField request={request} onSaved={() => setHaveIdentity(true)} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="文件路径" hint="在知识库里的位置，以 .md 结尾，例如 metrics/revenue.md。概念的 ID 就是去掉 .md 的路径。">
          <input className={`${inputClass} font-mono`} value={draft.path} onChange={(e) => set({ path: e.target.value })} placeholder="metrics/revenue.md" />
        </Field>
        <Field label="类型（type）" hint="必填。说明这是什么：指标、表、流程、政策……可以自己起名。">
          <input className={inputClass} list="kb-concept-types" value={draft.type} onChange={(e) => set({ type: e.target.value })} placeholder="Metric" />
          <datalist id="kb-concept-types">{typeChoices.map((type) => <option key={type} value={type} />)}</datalist>
        </Field>
      </div>
      {moved && (
        <label className="flex cursor-pointer items-start gap-2 text-xs text-zinc-300">
          <input type="checkbox" className="mt-0.5 accent-sky-500" checked={leaveStub} onChange={(e) => setLeaveStub(e.target.checked)} />
          <span>在原位置 {editing} 留一个“已移动”的废弃说明，指向新位置（推荐：别处的链接不会断）</span>
        </label>
      )}
      <Field label="标题">
        <input className={inputClass} value={draft.title} onChange={(e) => set({ title: e.target.value })} />
      </Field>
      <Field label="说明（description）" hint="一句话。目录（index.md）、搜索和 agent 都靠它了解这个概念。">
        <textarea className={`${inputClass} min-h-14`} value={draft.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="标签" hint="用逗号分隔。">
          <input className={inputClass} value={draft.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="finance, revenue" />
        </Field>
        <Field label="描述的资源（resource）" hint="这个概念描述的具体资产的地址，例如表或接口的 URL；抽象概念不填。">
          <input className={`${inputClass} font-mono text-xs`} value={draft.resource} onChange={(e) => set({ resource: e.target.value })} />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="状态">
          <select className={inputClass} value={draft.status} onChange={(e) => set({ status: e.target.value as Draft["status"] })}>
            <option value="stable">现行（stable）</option>
            <option value="draft">草稿（draft）：还没审过，可能不完整</option>
            <option value="deprecated">已废弃（deprecated）：保留作历史</option>
          </select>
        </Field>
        {draft.status === "deprecated" && (
          <Field label="替代它的概念（superseded_by）" hint="以 / 开头、从知识库根目录算起的路径。">
            <input className={`${inputClass} font-mono text-xs`} value={draft.supersededBy} onChange={(e) => set({ supersededBy: e.target.value })} placeholder="/metrics/gross-margin.md" />
          </Field>
        )}
      </div>
      <Field
        label="来源（sources）"
        hint="这个概念依据的材料：网址，或知识库里的路径（以 / 开头）。在正文里用 [^来源标识] 给具体说法标注来源。"
      >
        <div className="space-y-2">
          {draft.sources.map((source, index) => (
            <div key={index} className="grid gap-1.5 rounded-lg border border-white/10 p-2 sm:grid-cols-[7rem_1fr_auto]">
              <input className={`${inputClass} font-mono text-xs`} placeholder="标识 id" value={source.id} onChange={(e) => setSource(index, { id: e.target.value })} />
              <input className={`${inputClass} font-mono text-xs`} placeholder="https://… 或 /policies/x.md" value={source.resource} onChange={(e) => setSource(index, { resource: e.target.value })} />
              <button type="button" aria-label="删除这条来源" onClick={() => set({ sources: draft.sources.filter((_, i) => i !== index) })} className="rounded p-1.5 text-zinc-400 hover:bg-red-500/10 hover:text-red-200">
                <Trash2 className="size-3.5" />
              </button>
              <input className={`${inputClass} text-xs sm:col-span-1`} placeholder="名称" value={source.title} onChange={(e) => setSource(index, { title: e.target.value })} />
              <input className={`${inputClass} font-mono text-xs`} placeholder="作者，例如 team:finance 或 human:张三" value={source.author} onChange={(e) => setSource(index, { author: e.target.value })} />
              <input className={`${inputClass} font-mono text-xs sm:col-span-1`} placeholder="最后修改 2026-06-30" value={source.lastModified} onChange={(e) => setSource(index, { lastModified: e.target.value })} />
            </div>
          ))}
          <Button onClick={() => set({ sources: [...draft.sources, { id: "", resource: "", title: "", author: "", lastModified: "" }] })}>
            <Plus className="size-3.5" /> 添加来源
          </Button>
        </div>
      </Field>
      {draft.type.trim() === ATTESTED && (
        <div className="space-y-3 rounded-lg border border-violet-400/20 bg-violet-400/5 p-3">
          <div className="text-xs font-medium text-violet-200">计算证明</div>
          <p className="text-xs leading-relaxed text-zinc-400">
            规定一个数字必须怎样算。计算本身写在正文的 <code># Computation</code> 一节的代码块里；agent 只能填下面声明的参数，由服务器运行并校验。
            agent 不能修改这里的任何一项。
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="运行环境（runtime）">
              <select className={inputClass} value={draft.runtime} onChange={(e) => set({ runtime: e.target.value })}>
                <option value="sqlite">sqlite</option>
                {draft.runtime && draft.runtime !== "sqlite" && <option value={draft.runtime}>{draft.runtime}（CapyDesk 不能运行）</option>}
              </select>
            </Field>
            <Field label="数据库" hint="知识库里的文件（例如 /data/sales.db），或 source:名称（在知识库列表的“数据源”里设置）。">
              <input className={`${inputClass} font-mono text-xs`} value={draft.database} onChange={(e) => set({ database: e.target.value })} placeholder="/data/sales.db" />
            </Field>
          </div>
          <Field label="参数" hint="SQL 里用 :名称 引用，例如 WHERE year = :year。">
            <div className="space-y-1.5">
              {draft.parameters.map((parameter, index) => (
                <div key={index} className="flex flex-wrap items-center gap-1.5">
                  <input className={`${inputClass} w-36 font-mono text-xs`} placeholder="名称" value={parameter.name} onChange={(e) => setParameter(index, { name: e.target.value })} />
                  <select className={`${inputClass} w-32 text-xs`} value={parameter.type} onChange={(e) => setParameter(index, { type: e.target.value })}>
                    {["string", "integer", "number", "boolean", "date", "timestamp"].map((type) => <option key={type} value={type}>{type}</option>)}
                  </select>
                  <label className="flex items-center gap-1 text-xs text-zinc-300">
                    <input type="checkbox" className="accent-sky-500" checked={parameter.required} onChange={(e) => setParameter(index, { required: e.target.checked })} /> 必填
                  </label>
                  <button type="button" aria-label="删除这个参数" onClick={() => set({ parameters: draft.parameters.filter((_, i) => i !== index) })} className="rounded p-1.5 text-zinc-400 hover:bg-red-500/10 hover:text-red-200">
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              ))}
              <Button onClick={() => set({ parameters: [...draft.parameters, { name: "", type: "integer", required: true }] })}>
                <Plus className="size-3.5" /> 添加参数
              </Button>
            </div>
          </Field>
          <label className="flex cursor-pointer items-start gap-2 text-xs text-zinc-300">
            <input type="checkbox" className="mt-0.5 accent-sky-500" checked={draft.builtinAttester} onChange={(e) => set({ builtinAttester: e.target.checked })} />
            <span>
              用 CapyDesk 的校验代码（推荐）：核对运行的就是这里规定的 SQL、参数一致、值取自结果。会放进知识库的 <code>{BUILTIN_ATTESTER}</code>。
              {!draft.builtinAttester && draft.attesterFile && <span className="block text-zinc-500">现在用的是 {draft.attesterFile}：库里自带的代码只在沙箱里运行。</span>}
            </span>
          </label>
          {!/^#{1,6}\s+computation\s*$/im.test(draft.body) && (
            <Button onClick={() => set({ body: `${draft.body.replace(/\s+$/, "")}${COMPUTATION_TEMPLATE}` })}>在正文里加上 Computation 一节</Button>
          )}
        </div>
      )}
      <Field label="正文（Markdown）" hint="链接其他概念用相对路径，例如 [订单表](../tables/orders.md)；常用的小节有 # Schema、# Examples。">
        <textarea className={`${inputClass} min-h-72 font-mono text-xs leading-relaxed`} value={draft.body} onChange={(e) => set({ body: e.target.value })} />
      </Field>
      {error && <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-zinc-500">内容改了之后，作者和时间（generated）会更新为你和现在，之前的确认不再算数；“保存并确认”表示你写的内容你也确认无误。</span>
        <span className="ml-auto" />
        <Button onClick={onCancel}>取消</Button>
        <Button disabled={busy || !haveIdentity || !draft.type.trim() || !draft.path.trim()} onClick={() => void save(true)}>
          保存并确认
        </Button>
        <Button primary disabled={busy || !haveIdentity || !draft.type.trim() || !draft.path.trim()} onClick={() => void save()}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} 保存
        </Button>
      </div>
    </div>
  );
}
