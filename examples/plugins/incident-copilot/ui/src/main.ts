import { multica } from "@multica/plugin-sdk";
import { incidentSchema } from "../../shared/incident";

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
  #status { height: 5em; overflow: auto; overflow-wrap: anywhere; }
`;
document.head.append(style);
root.innerHTML = `
  <main>
    <h2>Incident Copilot</h2>
    <p id="issue" class="muted">正在读取任务…</p>
    <p class="muted">当前为插件骨架，检索、AI 建议、草稿和工单功能待开发。</p>
    <button id="check" type="button" disabled>检查服务连接</button>
    <p id="status" role="status" aria-live="polite">等待任务上下文。</p>
  </main>
`;

const issueLabel = document.getElementById("issue")!;
const status = document.getElementById("status")!;
const check = document.getElementById("check") as HTMLButtonElement;

async function start() {
  try {
    const context = await multica.context.get();
    if (!context.issue) {
      status.textContent = "请从任务详情页打开插件。";
      return;
    }
    const issue = await multica.issue.get();
    issueLabel.textContent = `${issue.identifier} · ${issue.title}`;
    status.textContent = "任务已读取，可以检查插件服务连接。";
    check.disabled = false;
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
        status.textContent = "连接成功：插件骨架已就绪，业务功能待开发。";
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
