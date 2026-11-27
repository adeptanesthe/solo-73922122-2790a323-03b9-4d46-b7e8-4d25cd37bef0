/* BookSync 单元测试（node --test）。
 * 模拟同页连续操作、响应乱序返回时，旧快照不得覆盖已显示的新账面，
 * 并验证试算过期判定与请求全部结束后的对账回调。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { BookSync } = require(
  path.resolve(__dirname, "..", "..", "app", "static", "book-sync.js")
);

function snap(revision, extra = {}) {
  return { revision, ...extra };
}

test("只接受 revision 更大的快照，乱序/迟到旧快照被丢弃", () => {
  const applied = [];
  const book = new BookSync((s) => applied.push(s.revision));

  // 先发的成交响应（rev=2）晚到；重置响应（rev=3）先到并已显示
  assert.equal(book.applySnapshot(snap(3, { tag: "reset" })), true);
  assert.equal(book.revision, 3);
  // 迟到的旧成交响应：必须被拒绝，不能把账面回退
  assert.equal(book.applySnapshot(snap(2, { tag: "late-fill" })), false);
  assert.equal(book.revision, 3);

  // 相同 revision 的重复/对账响应也不重复采用
  assert.equal(book.applySnapshot(snap(3)), false);
  assert.deepEqual(applied, [3]);
});

test("报成交后紧接重置的完整乱序场景：账面不回退", () => {
  const renders = [];
  const book = new BookSync((s) => renders.push(s));

  // 初始账面 rev=1
  book.applySnapshot(snap(1, { near_position: 2, orders: [{ id: "a" }] }));

  // 用户连续点：报成交（服务端最终 rev=2）、重置（服务端最终 rev=3）
  book.beginMutation(); // 成交请求发出
  book.beginMutation(); // 重置请求发出

  // 重置响应先回来（rev=3，空挂单、期初持仓）
  book.applySnapshot(snap(3, { near_position: 0, orders: [] }));
  // 成交响应迟到（rev=2，仍带旧挂单）—— 不得覆盖
  const accepted = book.applySnapshot(
    snap(2, { near_position: 3, orders: [{ id: "a", remaining: 0 }] })
  );
  assert.equal(accepted, false);

  // 页面仍显示重置后的新账面
  assert.equal(book.revision, 3);
  assert.deepEqual(renders[renders.length - 1].orders, []);
  assert.equal(renders[renders.length - 1].near_position, 0);
});

test("在途写请求全部结束时触发对账回调", () => {
  let drains = 0;
  const book = new BookSync(() => {}, () => drains++);

  book.beginMutation();
  book.beginMutation();
  assert.equal(book.endMutation(), false); // 还有 1 个在途，不对账
  assert.equal(drains, 0);
  assert.equal(book.endMutation(), true); // 最后一个结束，触发对账
  assert.equal(drains, 1);

  // 另一批操作结束时会再次对账
  book.beginMutation();
  assert.equal(book.endMutation(), true);
  assert.equal(drains, 2);

  // 对账拉回的旧 revision 会被丢弃；拉回更新的 revision 才采用
  book.applySnapshot(snap(5));
  assert.equal(book.applySnapshot(snap(4)), false); // 迟到的对账快照
  assert.equal(book.applySnapshot(snap(6)), true);  // 更新的账面
});

test("endMutation 不会变成负数", () => {
  const book = new BookSync(() => {});
  assert.equal(book.endMutation(), true);
  assert.equal(book.inFlight, 0);
});

test("试算在账面推进后判定为过期，未推进时仍有效", () => {
  const book = new BookSync(() => {});
  book.applySnapshot(snap(2));

  // 基于 rev=2 打开试算弹窗
  book.setTrialRevision(2);
  assert.equal(book.isTrialStale(), false);

  // 之后挂单成功，账面推进到 rev=3
  book.applySnapshot(snap(3));
  assert.equal(book.isTrialStale(), true);

  // 用户按新账面重新试算（基于 rev=3），重新变为有效
  book.setTrialRevision(3);
  assert.equal(book.isTrialStale(), false);

  // 关闭弹窗后不再判定
  book.clearTrial();
  assert.equal(book.isTrialStale(), false);
});

test("缺少 revision 的快照被忽略，不会破坏当前账面", () => {
  const book = new BookSync(() => {});
  book.applySnapshot(snap(5));
  assert.equal(book.applySnapshot({}), false);
  assert.equal(book.applySnapshot({ revision: "x" }), false);
  assert.equal(book.revision, 5);
});

test("noteRevision 只推进版本号、不触发渲染，旧版本被忽略", () => {
  const applied = [];
  const book = new BookSync((s) => applied.push(s.revision));
  book.applySnapshot(snap(3));

  // 拒单只回了 revision（无完整快照）：登记版本但不渲染
  assert.equal(book.noteRevision(4), true);
  assert.equal(book.revision, 4);
  assert.deepEqual(applied, [3]); // 没有触发 onApply

  // 旧版本/非法值被忽略
  assert.equal(book.noteRevision(4), false);
  assert.equal(book.noteRevision(2), false);
  assert.equal(book.noteRevision("x"), false);
  assert.equal(book.revision, 4);

  // 版本已推进：基于 rev=3 的试算判过期
  book.setTrialRevision(3);
  assert.equal(book.isTrialStale(), true);

  // 随后对账拉回的同版本快照不重复渲染，更高版本才渲染
  assert.equal(book.applySnapshot(snap(4)), false);
  assert.equal(book.applySnapshot(snap(5)), true);
  assert.deepEqual(applied, [3, 5]);
});

test("首屏 revision=0 的快照必须被采用（初始哨兵不能拒绝首屏）", () => {
  const applied = [];
  const book = new BookSync((s) => applied.push(s.revision));
  assert.equal(book.revision, null);
  // 服务端初始账面 revision 就是 0
  assert.equal(book.applySnapshot(snap(0)), true);
  assert.equal(book.revision, 0);
  // 重复的 0 快照（如对账）不再重复采用
  assert.equal(book.applySnapshot(snap(0)), false);
  // 之后正常接受更新版本
  assert.equal(book.applySnapshot(snap(1)), true);
  assert.deepEqual(applied, [0, 1]);
});
