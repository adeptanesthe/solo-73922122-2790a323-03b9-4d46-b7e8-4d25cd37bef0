/* 期货跨期保证金演练台前端逻辑 */
"use strict";

const $ = (sel) => document.querySelector(sel);

let state = null;
let messageTimer = null;

// 账面同步器：只接受更新的 revision，丢弃迟到的旧快照；写请求全部结束后对账。
const book = new BookSync(
  (snapshot) => {
    state = snapshot;
    render();
    markStaleTrialIfNeeded();
  },
  () => {
    // 所有在途写请求都结束：再拉一次服务端账面兜底对账，
    // 保证持仓、余单、最高保证金最终与服务端完全一致（旧 revision 会被丢弃）。
    reconcile();
  }
);

async function api(url, options = {}) {
  const resp = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `请求失败（HTTP ${resp.status}）`);
    err.payload = data;
    throw err;
  }
  return data;
}

/**
 * 发送一个会改动账面的请求（挂单/成交/撤单/重置）。
 * 连续点击不会被串行化：每个请求各自登记在途计数；响应乱序返回时，
 * 只有 revision 更大的快照会被采用，旧响应无法回退已显示的新账面。
 */
async function mutate(url, body) {
  book.beginMutation();
  try {
    const data = await api(url, { method: "POST", body: JSON.stringify(body) });
    return data;
  } finally {
    book.endMutation();
  }
}

/** 请求全部结束后的对账拉取：只读，不计入在途写请求，避免递归。 */
async function reconcile() {
  try {
    const snap = await api("/api/state");
    book.applySnapshot(snap, { stale: true });
  } catch (err) {
    showMessage(err.message);
  }
}

function showMessage(text, kind = "error") {
  const box = $("#message");
  box.className = `message ${kind}`;
  box.textContent = text;
  box.classList.remove("hidden");
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => box.classList.add("hidden"), kind === "error" ? 9000 : 4000);
}

function fmt(n) {
  return Number(n).toLocaleString("zh-CN");
}

function signed(n) {
  return (n > 0 ? "+" : "") + n;
}

const KIND_CN = { single: "单腿", spread: "跨期" };
const DIR_CN = { buy: "买入", sell: "卖出" };
const STATUS_CN = { active: "活动", filled: "全部成交", cancelled: "已撤销" };

function render() {
  if (!state) return;

  $("#stat-cash").textContent = fmt(state.cash);
  $("#stat-current").textContent = fmt(state.current_margin);
  $("#stat-max").textContent = fmt(state.max_margin);
  $("#stat-headroom").textContent = fmt(state.headroom);
  $("#stat-near").textContent = signed(state.near_position);
  $("#stat-far").textContent = signed(state.far_position);

  const maxCard = $("#stat-max").closest(".stat");
  const headCard = $("#stat-headroom").closest(".stat");
  maxCard.classList.toggle("over", state.max_margin > state.cash);
  headCard.classList.toggle("over", state.headroom < 0);
  headCard.classList.toggle("ok", state.headroom >= 0);

  const active = state.orders.filter((o) => o.status === "active");
  $("#active-count").textContent = active.length;
  $("#active-limit").textContent = state.limits.max_active_orders;
  $("#lot-limit").textContent = state.limits.max_lots_per_order;
  $("#combo-count").textContent = fmt(state.worst_meta.combinations);

  // 单据表
  const tbody = $("#orders-tbody");
  tbody.innerHTML = "";
  if (state.orders.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="hint">暂无单据，先在上方挂单。</td></tr>';
  }
  for (const o of state.orders) {
    const tr = document.createElement("tr");
    const ops =
      o.status === "active"
        ? `<form class="fill-form" data-action="fill" data-id="${o.id}">
             <input type="number" min="1" max="${o.remaining}" step="1" value="${o.remaining}"
                    name="lots" aria-label="成交手数">
             <button class="btn btn-sm btn-primary" type="submit">报成交</button>
           </form>
           <button class="btn btn-sm btn-danger" data-action="cancel" data-id="${o.id}">撤余单</button>`
        : '<span class="hint">—</span>';
    tr.innerHTML = `
      <td>#${o.seq}</td>
      <td>${KIND_CN[o.kind]}${o.kind === "spread" ? "（同步）" : ""}</td>
      <td>${o.legs_text}</td>
      <td>${DIR_CN[o.direction]}</td>
      <td class="num">${o.lots}</td>
      <td class="num">${o.filled}</td>
      <td class="num">${o.remaining}</td>
      <td><span class="badge badge-${o.status}">${STATUS_CN[o.status]}</span></td>
      <td><div class="fill-form">${ops}</div></td>`;
    tbody.appendChild(tr);
  }

  // 上限组合
  const meta = state.worst_meta;
  const over = state.max_margin > state.cash;
  $("#worst-summary").innerHTML = `
    <span>最高保证金：<b class="${over ? "over-limit" : ""}">${fmt(state.max_margin)} 元</b></span>
    <span>组合数（顶点枚举）：<b>${fmt(meta.combinations)}</b></span>
    <span>达成时近月净持仓：<b>${signed(meta.near_position)} 手</b></span>
    <span>达成时远月净持仓：<b>${signed(meta.far_position)} 手</b></span>
    <span>对冲配对：<b>${meta.pairs} 对（每对减 80 元）</b></span>
    <span>资金缺口：<b class="${over ? "over-limit" : ""}">${fmt(Math.max(0, state.max_margin - state.cash))} 元</b></span>`;

  const wt = $("#worst-tbody");
  wt.innerHTML = "";
  $("#worst-empty").style.display = active.length === 0 ? "block" : "none";
  for (const f of state.worst_fills) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>#${f.seq}（${KIND_CN[f.kind]}）</td>
      <td>${f.legs_text}</td>
      <td class="num">${f.fill_lots}</td>
      <td class="num">${f.remaining}</td>`;
    wt.appendChild(tr);
  }

  // 日志
  const logList = $("#log-list");
  logList.innerHTML = "";
  for (const line of state.logs.slice().reverse()) {
    const li = document.createElement("li");
    li.textContent = line;
    logList.appendChild(li);
  }

  // 账面已重渲染：若试算弹窗开着，按 revision 判定是否过期
  markStaleTrialIfNeeded();
}

function orderPreview() {
  const kind = $("#order-kind").value;
  const dir = $("#order-direction").value;
  const leg = $("#order-leg").value;
  $("#leg-wrap").style.display = kind === "single" ? "" : "none";
  let text;
  if (kind === "spread") {
    const near = dir === "buy" ? "买 +1" : "卖 -1";
    const far = dir === "buy" ? "卖 -1" : "买 +1";
    text = `跨期单：近月${near} / 远月${far}（每手，两腿等量同步成交）`;
  } else {
    const month = leg === "near" ? "近月" : "远月";
    text = `单腿单：${month}${DIR_CN[dir]}（每手，可独立成交）`;
  }
  $("#order-preview").textContent = text;
}

function readOrderForm() {
  return {
    kind: $("#order-kind").value,
    leg: $("#order-leg").value,
    direction: $("#order-direction").value,
    lots: Number($("#order-lots").value),
  };
}

// 期初设置（重置演练）
$("#setup-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const payload = {
    cash: Number($("#setup-cash").value),
    near_position: Number($("#setup-near").value),
    far_position: Number($("#setup-far").value),
  };
  try {
    const snap = await mutate("/api/setup", payload);
    const applied = book.applySnapshot(snap);
    if (applied) showMessage("已按新参数重置演练。", "success");
  } catch (err) {
    showMessage(err.message);
  }
});

// 挂单类型/方向联动提示
$("#order-kind").addEventListener("change", orderPreview);
$("#order-direction").addEventListener("change", orderPreview);
$("#order-leg").addEventListener("change", orderPreview);

// 提交挂单
$("#order-form").addEventListener("submit", async (ev) => {
  if (ev.submitter && ev.submitter.id === "btn-trial") return;
  ev.preventDefault();
  try {
    const data = await mutate("/api/orders", readOrderForm());
    book.applySnapshot(data.snapshot);
    showMessage("挂单成功，已按新挂单重算上限。", "success");
  } catch (err) {
    if (err.payload && err.payload.trial) {
      // 拒单（HTTP 422）：原持仓/挂单不变，但服务端已记拒单日志并推进 revision。
      // 只登记版本号（让旧试算判过期），不用局部对象渲染，完整账面留给对账 GET。
      showTrialModal(err.payload.trial, /*rejected=*/ true, err.message);
      showMessage(err.message, "error");
      book.noteRevision(err.payload.revision);
    } else {
      showMessage(err.message);
    }
    // 不再盲目 refresh()：写请求全部结束后 BookSync 会触发对账拉取，
    // 避免这里的 GET 与其他在途响应乱序互相覆盖。
  }
});

// 仅试算（只读请求，不计入在途写请求）
$("#btn-trial").addEventListener("click", async () => {
  try {
    const data = await api("/api/orders/trial", {
      method: "POST",
      body: JSON.stringify(readOrderForm()),
    });
    showTrialModal(data.trial, /*rejected=*/ false, null);
  } catch (err) {
    showMessage(err.message);
  }
});

function showTrialModal(trial, rejected, errorText) {
  // 登记试算所依据的账面版本，供后续判过期
  book.setTrialRevision(trial.revision);
  // 拒单弹窗本身已说明“原持仓/挂单不变”，无需再叠加过期条；
  // 过期标记仅用于纯试算弹窗（账面在试算之后又发生了变更）
  const staleBanner = rejected ? "" : `
    <div class="trial-stale-banner hidden" id="trial-stale-banner">
      ⚠ 该试算基于更早的账面，账面之后已发生变更，结果已过期；请按当前账面重新试算。
    </div>`;
  const head = rejected
    ? `<div class="trial-head reject">✗ ${errorText || "试挂超出资金，拒单"}（原持仓和挂单不变）</div>`
    : `<div class="trial-head accept">✓ 试算通过：该单挂出后上限仍不超过账户资金（未实际挂单）</div>`;
  const rows = trial.fills
    .map(
      (f) => `<tr>
        <td>${f.is_candidate ? "本次试挂单" : "活动挂单"}${f.seq ? " #" + f.seq : ""}</td>
        <td>${f.legs_text}</td>
        <td class="num">${f.fill_lots}</td>
        <td class="num">${f.remaining}</td>
      </tr>`
    )
    .join("");
  $("#trial-body").innerHTML = `
    ${head}
    ${staleBanner}
    <dl class="kv">
      <dt>账户资金</dt><dd>${fmt(trial.cash)} 元</dd>
      <dt>试算最高保证金</dt><dd class="${trial.accepted ? "" : "over-limit"}">${fmt(trial.projected_max_margin)} 元</dd>
      <dt>当前持仓保证金</dt><dd>${fmt(trial.projected_current_margin)} 元</dd>
      <dt>资金缺口</dt><dd class="${trial.shortfall > 0 ? "over-limit" : ""}">${fmt(trial.shortfall)} 元</dd>
      <dt>达成时近月 / 远月净持仓</dt><dd>${signed(trial.projected_near)} / ${signed(trial.projected_far)} 手</dd>
      <dt>对冲配对 / 枚举组合数</dt><dd>${trial.projected_pairs} 对 / ${fmt(trial.combinations)} 组</dd>
    </dl>
    <h3>达到最高保证金的一组成交手数</h3>
    <table class="table">
      <thead><tr><th>单据</th><th>合约腿</th><th>成交手数</th><th>剩余手数</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="hint">该组合下没有单据需要成交。</td></tr>'}</tbody>
    </table>`;
  $("#trial-modal").classList.remove("hidden");
  markStaleTrialIfNeeded();
}

/** 试算弹窗打开且账面已超过试算版本时，显示过期标记。 */
function markStaleTrialIfNeeded() {
  const modal = $("#trial-modal");
  if (!modal || modal.classList.contains("hidden")) return;
  const banner = $("#trial-stale-banner");
  if (!banner) return;
  banner.classList.toggle("hidden", !book.isTrialStale());
}

function closeTrialModal() {
  $("#trial-modal").classList.add("hidden");
  book.clearTrial();
}

$("#trial-close").addEventListener("click", closeTrialModal);
$("#trial-modal").addEventListener("click", (ev) => {
  if (ev.target.id === "trial-modal") closeTrialModal();
});

// 撤余单（事件委托）
$("#orders-tbody").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-action='cancel']");
  if (!btn) return;
  ev.preventDefault();
  try {
    const snap = await mutate(`/api/orders/${btn.dataset.id}/cancel`, {});
    book.applySnapshot(snap);
    showMessage("已撤销未成交部分，并重新计算上限。", "success");
  } catch (err) {
    showMessage(err.message);
  }
});

// 报成交（事件委托）
$("#orders-tbody").addEventListener("submit", async (ev) => {
  const form = ev.target.closest("form[data-action='fill']");
  if (!form) return;
  ev.preventDefault();
  const input = form.querySelector("input[name='lots']");
  try {
    const snap = await mutate(`/api/orders/${form.dataset.id}/fill`, {
      lots: Number(input.value),
    });
    book.applySnapshot(snap);
    showMessage("成交已登记，净持仓与剩余手数已更新，并重算上限。", "success");
  } catch (err) {
    showMessage(err.message);
  }
});

async function init() {
  orderPreview();
  try {
    const snap = await api("/api/state");
    book.applySnapshot(snap);
    $("#setup-cash").value = state.cash;
    $("#setup-near").value = state.near_position;
    $("#setup-far").value = state.far_position;
  } catch (err) {
    showMessage(err.message);
  }
}

init();
