import { multica } from "@multica/plugin-sdk";
import { incidentSchema } from "../../shared/incident";
import { scopedRetrievalSchema, type RetrievalInput } from "../../shared/retrieval";
import { scopedAdviceSchema } from "../../shared/advice";
import { adviceFailureSchema } from "../../shared/advice-failure";
import { createDraftEditor } from "./draft-editor";

const root = document.getElementById("root");
if (!root) throw new Error("Plugin root is unavailable");

const style = document.createElement("style");
style.textContent = `
  body { margin: 0; background: var(--background); color: var(--foreground);
    font: var(--text-body, 14px) var(--font-ui, sans-serif); }
  main { display: grid; gap: 12px; padding: 14px; }
  h2, p { margin: 0; }
  h2 { font-size: var(--text-body, 14px); }
  .muted { color: var(--muted-foreground); }
  button { justify-self: start; padding: 6px 10px; color: var(--foreground);
    background: var(--surface, var(--background)); border: 1px solid var(--border);
    border-radius: var(--radius-control, 6px); font: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--ring, var(--foreground)); outline-offset: 2px; }
  button:disabled { cursor: default; opacity: 0.5; }
  input, select, textarea { width: 100%; box-sizing: border-box; padding: 8px; font: inherit;
    color: var(--foreground); background: var(--background); border: 1px solid var(--border);
    border-radius: var(--radius-control, 6px); }
  input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--ring, var(--foreground)); outline-offset: 2px; }
  form, label { display: grid; gap: 8px; }
  #status { min-height: 3em; overflow-wrap: anywhere; }
  #results { height: 360px; overflow: auto; padding: 4px; }
  article { border: 1px solid var(--border); border-radius: var(--radius-control, 6px); padding: 10px; margin-bottom: 10px; }
  h3 { margin: 0 0 8px; font-size: inherit; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; margin: 8px 0; }
`;
document.head.append(style);
root.innerHTML = `
  <main>
    <h2>Incident Copilot</h2>
    <p id="issue" class="muted">正在读取任务…</p>
    <button id="check" type="button" disabled>检查服务连接</button>
    <form id="search-form">
      <label>故障问题<input id="query" required minlength="2" maxlength="500" placeholder="例如：支付服务拿不到数据库连接" disabled></label>
      <label>检索模式<select id="mode" disabled>
        <option value="keyword">关键词：按错误码和文字查找</option>
        <option value="vector">向量：按意思查找</option>
        <option value="hybrid">混合：融合关键词与向量排名</option>
      </select></label>
      <button id="search" type="submit" disabled>检索手册</button>
      <button id="advise" type="button" disabled>生成带引用建议（混合检索）</button>
    </form>
    <p id="status" role="status" aria-live="polite">等待任务上下文。</p>
    <section id="results" aria-label="原文引用" aria-busy="false"></section>
  </main>
`;

const issueLabel = document.getElementById("issue")!;
const status = document.getElementById("status")!;
const check = document.getElementById("check") as HTMLButtonElement;
const form = document.getElementById("search-form") as HTMLFormElement;
const query = document.getElementById("query") as HTMLInputElement;
const mode = document.getElementById("mode") as HTMLSelectElement;
const submit = document.getElementById("search") as HTMLButtonElement;
const advise = document.getElementById("advise") as HTMLButtonElement;
const results = document.getElementById("results")!;
const labels = { keyword: "关键词", vector: "向量", hybrid: "混合" };
function clearResults() { results.replaceChildren(); }

async function start() {
  try {
    const context = await multica.context.get();
    if (!context.issue) {
      status.textContent = "请从任务详情页打开插件。";
      return;
    }
    const issue = await multica.issue.get();
    const draftEditor = createDraftEditor(root!.querySelector("main")!, {
      workspaceId: context.workspace.id, issueId: context.issue.id,
    }, issue.title);
    await draftEditor.refresh();
    await draftEditor.refreshTicket();
    issueLabel.textContent = `${issue.identifier} · ${issue.title}`;
    status.textContent = "任务已读取，可以检查插件服务连接。";
    check.disabled = false;
    query.disabled = false;
    mode.disabled = false;
    submit.disabled = false;
    advise.disabled = false;
    advise.onclick = async () => {
      if (advise.disabled || !form.reportValidity()) return;
      const question = query.value.trim();
      if (question.length < 2) { status.textContent = "请输入至少两个字符的问题。"; return; }
      submit.disabled = advise.disabled = query.disabled = mode.disabled = true;
      clearResults();
      results.setAttribute("aria-busy", "true");
      status.textContent = "正在混合检索资料并生成建议…";
      try {
        const response = await multica.hooks.invoke("generate_advice", { query: question });
        if (response.status !== "ok" || response.error) throw new Error(response.error || "生成失败，请检查模型配置。");
        const failure = adviceFailureSchema.safeParse(response.output);
        if (failure.success) {
          if (failure.data.workspaceId !== context.workspace.id || failure.data.issueId !== context.issue?.id) {
            throw new Error("失败响应的任务范围不匹配。");
          }
          throw new Error(failure.data.failure.message);
        }
        const parsed = scopedAdviceSchema.safeParse(response.output);
        if (!parsed.success) throw new Error("建议返回格式无效。");
        const data = parsed.data;
        if (data.workspaceId !== context.workspace.id || data.issueId !== context.issue?.id
          || data.result.query !== question) throw new Error("建议的任务范围或问题不匹配。");
        const { advice, evidence } = data.result;
        const ids = new Set(evidence.map((entry) => entry.id));
        const statements = [...advice.candidateCauses, ...advice.checks, ...advice.conditions];
        if (statements.some((entry) => entry.citations.some((id) => !ids.has(id)))) throw new Error("建议含无效引用。");
        const useDraft = document.createElement("button");
        useDraft.type = "button"; useDraft.textContent = "将建议填入草稿";
        useDraft.onclick = () => { draftEditor.useAdvice(data.result); };
        results.append(useDraft);
        status.textContent = advice.status === "insufficient_evidence" ? "资料不足，请补充信息。"
          : "候选建议：仅检查了引用编号，尚不能保证原文支持全部结论，请人工核对。";
        const addText = (title: string, text: string) => {
          const article = document.createElement("article");
          const heading = document.createElement("h3"); heading.textContent = title;
          const content = document.createElement("pre"); content.textContent = text;
          article.append(heading, content); results.append(article);
        };
        addText("现象摘要", advice.summary);
        for (const [title, entries] of [["候选原因", advice.candidateCauses], ["建议检查", advice.checks],
          ["操作条件", advice.conditions]] as const) {
          for (const entry of entries) addText(title, `${entry.text} ${entry.citations.map((id) => `[${id}]`).join(" ")}`);
        }
        if (advice.missingInformation.length) addText("需要补充的信息", advice.missingInformation.join("\n"));
        for (const entry of evidence) addText(`[${entry.id}] ${entry.title} · ${entry.stepId || entry.documentId}`,
          `${entry.source} · 第 ${entry.startLine}–${entry.endLine} 行\n${entry.content}`);
      } catch (error) {
        clearResults();
        status.textContent = error instanceof Error && /in time|timeout|did not answer/i.test(error.message)
          ? "等待服务响应超时，本次未取得有效建议。请稍后手动重试。"
          : error instanceof Error ? error.message : "生成失败，请稍后手动重试。";
      } finally {
        submit.disabled = advise.disabled = query.disabled = mode.disabled = false;
        results.setAttribute("aria-busy", "false");
      }
    };
    mode.onchange = () => {
      clearResults();
      status.textContent = `已选择${labels[mode.value as RetrievalInput["mode"]]}模式，请点击检索。`;
    };
    query.oninput = () => { clearResults(); status.textContent = "问题已修改，请重新检索。"; };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled || !form.reportValidity()) return;
      const selectedMode = mode.value as RetrievalInput["mode"];
      const question = query.value.trim();
      if (question.length < 2) { status.textContent = "请输入至少两个字符的问题。"; return; }
      submit.disabled = advise.disabled = query.disabled = mode.disabled = true;
      results.setAttribute("aria-busy", "true");
      clearResults();
      status.textContent = `正在进行${labels[selectedMode]}检索…`;
      try {
        const response = await multica.hooks.invoke("search_runbook", { query: question, mode: selectedMode, limit: 5 });
        if (response.status !== "ok" || response.error) throw new Error(response.error || "检索失败，请检查插件配置。 ");
        const output = scopedRetrievalSchema.safeParse(response.output);
        if (!output.success) throw new Error("检索服务返回了无法识别的结果。");
        const data = output.data;
        if (data.workspaceId !== context.workspace.id || data.issueId !== context.issue?.id
          || data.result.mode !== selectedMode || data.result.query !== question) {
          throw new Error("检索结果的任务范围、问题或模式不匹配。");
        }
        status.textContent = `${labels[selectedMode]} · ${data.result.results.length} 条候选。${data.result.message}`;
        for (const [index, hit] of data.result.results.entries()) {
          const article = document.createElement("article");
          const title = document.createElement("h3");
          title.textContent = `[${index + 1}] ${hit.title} · ${hit.stepId || hit.documentId}`;
          const location = document.createElement("p");
          location.className = "muted";
          location.textContent = `${hit.source} · 第 ${hit.startLine}–${hit.endLine} 行 · ${hit.headingPath.join(" > ")}`;
          const quote = document.createElement("pre");
          quote.textContent = hit.content;
          const score = document.createElement("p");
          score.className = "muted";
          score.textContent = `${selectedMode === "hybrid" ? "RRF 分数" : selectedMode === "vector" ? "余弦相似度" : "关键词分数"}：${hit.score.toFixed(6)}`;
          if (data.result.mode === "hybrid") {
            const ranks = data.result.results[index].ranks;
            score.textContent += ` · 关键词名次 ${ranks.keyword ?? "未入榜"} · 向量名次 ${ranks.vector ?? "未入榜"}`;
          }
          article.append(title, location, quote, score);
          results.append(article);
        }
      } catch (error) {
        clearResults();
        status.textContent = error instanceof Error ? error.message : "检索失败，请重试。";
      } finally {
        submit.disabled = advise.disabled = query.disabled = mode.disabled = false;
        results.setAttribute("aria-busy", "false");
      }
    };
    check.onclick = async () => {
      check.disabled = true;
      status.textContent = "正在连接插件服务…";
      try {
        const result = await multica.hooks.invoke("get_incident", {});
        const incident = incidentSchema.safeParse(result.output);
        if (result.status !== "ok" || result.error || !incident.success) {
          throw new Error(result.error || "插件服务返回了无法识别的结果。");
        }
        if (incident.data.issueId !== context.issue?.id || incident.data.workspaceId !== context.workspace.id) {
          throw new Error("插件服务返回的任务范围不匹配。");
        }
        status.textContent = "连接成功，可以检索手册。";
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : "连接失败，请重试。";
      } finally {
        check.disabled = false;
      }
    };
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "读取任务失败。";
  } finally {
    multica.ui.resize(document.body.scrollHeight + 16);
  }
}

void start();
