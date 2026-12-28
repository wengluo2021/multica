import { multica } from "@multica/plugin-sdk";
import { incidentSchema } from "../../shared/incident";
import { draftContentSchema, draftResponseSchema, type Draft, type DraftContent, type DraftScope } from "../../shared/draft";
import { ticketResponseSchema, type TicketOperation } from "../../shared/ticket";

export function createDraftEditor(parent: HTMLElement, scope: DraftScope, initialTitle: string) {
  const section = document.createElement("section");
  section.innerHTML = `<h3>工单草稿</h3>
    <label>标题<input data-field="title" maxlength="200"></label>
    <label>描述<textarea data-field="description" rows="8" maxlength="10000"></textarea></label>
    <label>优先级<select data-field="priority"><option value="low">低</option><option value="medium">中</option><option value="high">高</option><option value="urgent">紧急</option></select></label>
    <button data-action="save" type="button" disabled>保存草稿</button>
    <button data-action="read" type="button">读取最新草稿</button>
    <button data-action="load" type="button" disabled>采用已读取版本</button>
    <p role="status" aria-live="polite"></p>
    <pre aria-label="服务端草稿预览"></pre>
    <h3>本地模拟工单</h3>
    <label><input data-field="confirm-ticket" type="checkbox">我已核对当前已保存版本及引用，同意创建本地模拟工单</label>
    <button data-action="submit-ticket" type="button" disabled>确认并创建模拟工单</button>
    <button data-action="read-ticket" type="button">查询工单状态</button>
    <p data-ticket-status role="status" aria-live="polite"></p>
    <pre data-ticket-preview aria-label="批准快照"></pre>`;
  parent.append(section);
  const title = section.querySelector<HTMLInputElement>("[data-field=title]")!;
  const description = section.querySelector<HTMLTextAreaElement>("textarea")!;
  const priority = section.querySelector<HTMLSelectElement>("select")!;
  const save = section.querySelector<HTMLButtonElement>("[data-action=save]")!;
  const read = section.querySelector<HTMLButtonElement>("[data-action=read]")!;
  const load = section.querySelector<HTMLButtonElement>("[data-action=load]")!;
  const status = section.querySelector("p")!;
  const preview = section.querySelector("pre")!;
  const confirmTicket = section.querySelector<HTMLInputElement>("[data-field=confirm-ticket]")!;
  const submitTicket = section.querySelector<HTMLButtonElement>("[data-action=submit-ticket]")!;
  const readTicket = section.querySelector<HTMLButtonElement>("[data-action=read-ticket]")!;
  const ticketStatus = section.querySelector<HTMLElement>("[data-ticket-status]")!;
  const ticketPreview = section.querySelector<HTMLElement>("[data-ticket-preview]")!;
  ticketStatus.style.height = "5em"; ticketStatus.style.overflow = "auto";
  ticketPreview.style.height = "12em"; ticketPreview.style.overflow = "auto";
  confirmTicket.style.width = "auto";
  let operation: TicketOperation | null = null;
  let ticketBusy = false;
  let ticketReady = false;
  function ticketControls() {
    submitTicket.disabled = ticketBusy || busy || !ticketReady || !ready || dirty || conflict || version === 0
      || !!operation || !confirmTicket.checked;
    readTicket.disabled = ticketBusy;
    confirmTicket.disabled = ticketBusy || busy || !!operation || dirty || conflict || version === 0;
  }
  function resetConfirmation() { confirmTicket.checked = false; ticketControls(); }
  function showOperation(value: TicketOperation | null) {
    operation = value;
    const labels = { approved: "已批准，尚未发送。请联系管理员核对，不会自动重新提交。",
      submitting: "正在提交，请查询状态，不要重复创建。", submitted: "已创建本地模拟工单",
      needs_reconcile: "创建结果不明，待核对。查询只检查已有结果，不会再次创建。",
      failed: "已确认创建失败，当前记录不自动重试。" };
    ticketStatus.textContent = value ? `${labels[value.state]}${value.externalId ? `：${value.externalId}` : ""}`
      + (value.providerStatus ? `\n查询状态：${({ open: "待处理", closed: "已关闭", not_found: "未查到，不能据此认定未创建", unavailable: "暂不可用，请稍后查询" })[value.providerStatus]}` : "")
      : "暂无本地模拟工单。请先保存并核对草稿。";
    ticketPreview.textContent = value ? `批准版本 ${value.snapshot.version}\n${value.snapshot.content.title}\n${value.snapshot.content.description}` : "暂无批准快照。";
  }
  async function refreshTicket() {
    if (ticketBusy) return;
    ticketBusy = true; ticketControls(); ticketStatus.textContent = "正在查询本地模拟工单…";
    try {
      const response = await multica.hooks.invoke("get_ticket_status", {});
      if (response.status !== "ok" || response.error) throw new Error("查询失败，请稍后手动查询。");
      const data = ticketResponseSchema.parse(response.output);
      if (data.workspaceId !== scope.workspaceId || data.issueId !== scope.issueId) throw new Error("工单任务范围不匹配。");
      if (data.result.status !== "current") throw new Error("查询暂不可用，请稍后手动查询。");
      showOperation(data.result.operation); ticketReady = true;
    } catch (error) {
      ticketReady = false;
      ticketStatus.textContent = error instanceof Error ? error.message : "查询失败。";
    } finally { ticketBusy = false; ticketControls(); }
  }
  confirmTicket.onchange = ticketControls;
  readTicket.onclick = () => { void refreshTicket(); };
  submitTicket.onclick = async () => {
    if (submitTicket.disabled) return;
    ticketBusy = true; controls(); ticketStatus.textContent = "正在创建本地模拟工单…";
    try {
      const response = await multica.hooks.invoke("submit_ticket", { approvedVersion: version, confirmed: true });
      if (response.status !== "ok" || response.error) throw new Error("提交结果未确认，请查询状态核对，不要重复创建。");
      const data = ticketResponseSchema.parse(response.output);
      if (data.workspaceId !== scope.workspaceId || data.issueId !== scope.issueId) throw new Error("工单任务范围不匹配。");
      if (data.result.status === "conflict") {
        conflict = true; ticketStatus.textContent = "草稿版本已变化，请读取最新版本并重新核对。";
      } else if (data.result.status === "recorded" || data.result.status === "existing") {
        showOperation(data.result.operation);
      } else throw new Error("提交结果未确认，请查询状态核对，不要重复创建。");
    } catch (error) {
      ticketReady = false;
      ticketStatus.textContent = error instanceof Error ? error.message : "提交结果未确认，请查询状态核对。";
    } finally { ticketBusy = false; resetConfirmation(); controls(); }
  };
  title.value = initialTitle; priority.value = "medium";
  let version = 0;
  let source: DraftContent["source"] = null;
  let remote: Draft | null = null;
  let dirty = false;
  let ready = false;
  let busy = false;
  let conflict = false;
  function controls() {
    save.disabled = !ready || busy || ticketBusy || conflict;
    read.disabled = busy || ticketBusy;
    load.disabled = busy || ticketBusy || !remote;
    title.disabled = description.disabled = priority.disabled = busy || ticketBusy;
    ticketControls();
  }
  function apply(draft: Draft) {
    title.value = draft.content.title; description.value = draft.content.description;
    priority.value = draft.content.priority; source = draft.content.source;
    version = draft.version; dirty = false; conflict = false;
    resetConfirmation();
    status.textContent = `已载入版本 ${version}。`;
  }
  function showRemote(draft: Draft | null) {
    remote = draft;
    preview.textContent = draft ? `服务端版本 ${draft.version}\n${draft.content.title}\n${draft.content.description}`
      + (draft.content.source ? `\n\n生成建议与引用快照\n${JSON.stringify(draft.content.source, null, 2)}` : "") : "服务端暂无草稿。";
  }
  for (const field of [title, description, priority]) field.addEventListener("input", () => {
    dirty = true; status.textContent = `本地编辑未保存，基于版本 ${version}。`;
    resetConfirmation();
  });
  async function refresh() {
    if (busy || ticketBusy) return;
    busy = true; controls(); status.textContent = "正在读取草稿…";
    try {
      const response = await multica.hooks.invoke("get_incident", {});
      if (response.status !== "ok" || response.error) throw new Error("读取草稿失败，请重试。");
      const data = incidentSchema.parse(response.output);
      if (data.workspaceId !== scope.workspaceId || data.issueId !== scope.issueId) throw new Error("草稿任务范围不匹配。");
      if (data.failure || !data.capabilities.drafts) throw new Error("草稿存储暂不可用，请检查服务配置。");
      ready = true;
      showRemote(data.draft ?? null);
      if (remote && !dirty) apply(remote);
      else if (remote && remote.version !== version) {
        conflict = true;
        status.textContent = "已有新版本，本地编辑已保留。请比较下方内容，采用已读取版本后重新编辑。";
      } else {
        conflict = false;
        status.textContent = `读取完成，当前基于版本 ${version}，本地编辑已保留。`;
      }
    } catch (error) { status.textContent = error instanceof Error ? error.message : "读取草稿失败。"; }
    finally { busy = false; controls(); }
  }
  read.onclick = () => { void refresh(); };
  load.onclick = () => { if (remote && !busy) { apply(remote); controls(); } };
  save.onclick = async () => {
    if (save.disabled) return;
    const content = draftContentSchema.safeParse({ title: title.value, description: description.value,
      priority: priority.value, source });
    if (!content.success) { status.textContent = "请填写标题和描述，并检查字段长度。"; return; }
    busy = true; controls(); status.textContent = "正在保存草稿…";
    try {
      const response = await multica.hooks.invoke("save_draft", { expectedVersion: version, content: content.data });
      if (response.status !== "ok" || response.error) throw new Error("保存结果未确认，请读取最新草稿后核对。");
      const data = draftResponseSchema.parse(response.output);
      if (data.workspaceId !== scope.workspaceId || data.issueId !== scope.issueId) throw new Error("草稿任务范围不匹配。");
      if (data.result.status === "unavailable") throw new Error("保存结果未确认，请读取最新草稿后核对。");
      if (data.result.status === "conflict") {
        showRemote(data.result.current); conflict = true;
        status.textContent = "版本冲突，本地编辑已保留。请比较服务端草稿，采用已读取版本后重新编辑。";
      } else { showRemote(data.result.draft); apply(data.result.draft); status.textContent = `草稿已保存为版本 ${version}。`; }
    } catch (error) {
      conflict = true;
      status.textContent = error instanceof Error ? error.message : "保存失败，请读取最新草稿后核对。";
    } finally { busy = false; controls(); }
  };
  return {
    refresh,
    refreshTicket,
    useAdvice(value: NonNullable<DraftContent["source"]>) {
      if (busy || ticketBusy) return;
      source = value;
      description.value = [value.advice.summary,
        ...value.advice.checks.map((entry) => `${entry.text} ${entry.citations.map((id) => `[${id}]`).join(" ")}`),
        ...value.advice.conditions.map((entry) => `操作条件：${entry.text}`)].join("\n\n");
      dirty = true; status.textContent = `建议已填入本地草稿，尚未保存，基于版本 ${version}。`;
      resetConfirmation();
    },
  };
}
