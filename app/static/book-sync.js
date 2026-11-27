/*
 * 账面同步核心（无 DOM 依赖，可被 Node 单元测试直接 require）。
 *
 * 解决的问题：同一页面上连续提交挂单 / 报成交 / 撤余单 / 重置时，HTTP 响应
 * 可能不按发送顺序返回。若每个响应都整体覆盖页面账面，迟到的旧响应就会把
 * 已经显示的新账面“回退”成旧持仓、旧挂单。
 *
 * 思路：服务端为每次账面变更分配严格单调递增的 revision。客户端只接受
 * revision 更大的快照，迟到的旧快照直接丢弃；所有写请求都结束后再拉一次
 * /api/state 对账，保证页面最终与服务端一致。试算结果同样携带它所依据的
 * revision，账面推进后，已打开的旧试算会被标记为过期。
 */
"use strict";

class BookSync {
  /**
   * @param {(snapshot: object, meta: {stale: boolean}) => void} onApply
   *   快照被接受时回调（用于渲染）；stale=true 表示这是请求全部结束后的
   *   对账拉取，且其 revision 不新于当前账面（通常不会触发渲染）。
   * @param {() => void} [onDrain] 所有写请求都结束时回调（用于触发对账）。
   */
  constructor(onApply, onDrain) {
    this._onApply = onApply;
    this._onDrain = onDrain || (() => {});
    // 已采用账面的版本号；null 表示尚未采用任何快照（首屏服务端 revision=0
    // 也必须能被采用，因此不能用 0 作为初始哨兵）
    this._revision = null;
    this._inFlight = 0; // 在途写请求数（挂单/成交/撤单/重置）
    this._trialRevision = null; // 当前弹窗里试算所依据的 revision
  }

  get revision() {
    return this._revision;
  }

  get inFlight() {
    return this._inFlight;
  }

  /**
   * 处理一张服务端快照。只有 revision 严格更新时才采用并触发 onApply，
   * 旧快照（含迟到响应）一律丢弃，绝不覆盖已显示的新账面。
   * @returns {boolean} 快照是否被采用。
   */
  applySnapshot(snapshot, options = {}) {
    const rev = Number(snapshot && snapshot.revision);
    if (!Number.isInteger(rev)) {
      return false; // 无版本号，丢弃
    }
    // 首屏（_revision 为 null）总是采用；之后只接受严格更新的版本，
    // 旧快照（含迟到响应）一律丢弃，绝不覆盖已显示的新账面。
    if (this._revision !== null && rev <= this._revision) {
      return false;
    }
    this._revision = rev;
    this._onApply(snapshot, { stale: !!options.stale });
    return true;
  }

  /** 登记一个写请求（在 fetch 之前调用）。 */
  beginMutation() {
    this._inFlight += 1;
  }

  /**
   * 写请求结束（无论成功失败）时调用。返回 true 表示这是最后一个在途请求，
   * 调用方应据此触发一次对账拉取。
   */
  endMutation() {
    this._inFlight = Math.max(0, this._inFlight - 1);
    if (this._inFlight === 0) {
      this._onDrain();
      return true;
    }
    return false;
  }

  /**
   * 仅登记服务端账面已推进到某个版本（例如 422 拒单响应只回了 revision、
   * 没有完整快照），不触发渲染。用于让旧试算被判过期；实际账面留给随后的
   * 对账 GET 拉回。返回该版本是否新于当前版本。
   */
  noteRevision(rev) {
    const n = Number(rev);
    if (!Number.isInteger(n)) return false;
    if (this._revision !== null && n <= this._revision) return false;
    this._revision = n;
    return true;
  }

  /** 登记当前弹窗里展示的试算所依据的账面版本号。 */
  setTrialRevision(rev) {
    const n = Number(rev);
    this._trialRevision = Number.isInteger(n) ? n : null;
  }

  /** 关闭试算弹窗时清空登记。 */
  clearTrial() {
    this._trialRevision = null;
  }

  /** 当前试算是否已因账面推进而过期。 */
  isTrialStale() {
    return this._trialRevision !== null && this._revision > this._trialRevision;
  }
}

// 同时支持浏览器全局与 Node require（Node 测试用）
if (typeof module !== "undefined" && module.exports) {
  module.exports = { BookSync };
}
if (typeof window !== "undefined") {
  window.BookSync = BookSync;
}
