/**
 * 长任务管理器：宿主拉取 / 转换 / 写回共用的纯状态机。
 *
 * 职责：
 * - 每任务一个 AbortController，signal 透传给 fetch（拉取）与 zip.js add/getData（转换）
 * - 暂停 = checkpoint 落盘 → abort → state=paused，半成品保留待续传
 * - 中止 = abort + 清理半成品，state=aborted
 * - 断点清单持久化由注入的 adapter 完成（浏览器 OPFS / 测试内存 Map），core 无 DOM/存储依赖
 *
 * ⚠️ 关于「半成品保留待续传」这句（2026-09-28 逐字复核）：
 * - **宿主拉取**：成立 —— 暂停时 close 可写流而不 abort，OPFS 半成品留在磁盘上；
 * - **转换**：**2026-09-28 起成立** —— 此前半成品随 `worker.terminate()` 一起丢，
 *   该句对转换路径曾是**假事实**（产物缺条目的根因）。现在暂停走**协作式收尾**
 *   （worker 把已写部分 close 成合法 zip → 主线程落 OPFS），并由**专用通道**
 *   `setPauseCheckpoint()` 写下真断点。
 * - 为什么真断点走专用通道、而不是放宽 `onCheckpoint` 的 RUNNING 门：那道门是**防尾事件**的
 *   （暂停后到达的在途进度回调会把真断点覆盖成陈旧台账），而真断点只能在暂停收尾**之后**
 *   才存在 ⇒ 给暂停态一条显式、一次性的写入通道，两条保护同时成立。
 *   详见 `.trellis/spec/frontend/state-management.md` §8。
 *
 * state: queued | running | retrying | paused | done | failed | aborted
 *
 * 状态机纪律（2026-12-08 审计）：
 * 1. **状态集合封闭**：只允许上述七个值，任何其它字符串一律视为调用方 bug（抛错）。
 * 2. **迁移必须显式**：所有状态变更统一走 `transition()`，由 `ALLOWED_TRANSITIONS`
 *    逐对校验；`queued → done` 这种跳步迁移一律拒绝。
 * 3. **终态不可改写**：`done / failed / aborted` 是终态，任何从终态出发的迁移、
 *    或对终态的二次写入都被拒绝 —— 否则「先标失败又被迟到回调标成完成」会让
 *    用户在队列里看到与事实相反的结论。
 * 4. **signal 生命周期**：`start()` 建 controller；`pause/abort/fail` 主动 abort，
 *    四种结束路径（pause / abort / complete / fail）都必须释放 controller 引用，
 *    避免长任务把监听器与大数据常驻到页面关闭。
 */

import { logger } from './logger.js';

export const TASK_STATES = Object.freeze({
  /** 已登记、尚未开始执行（批量入队后逐个启动）。 */
  QUEUED: 'queued',
  RUNNING: 'running',
  /** 失败后等待退避重试（仍有执行体在途或即将重跑）。 */
  RETRYING: 'retrying',
  PAUSED: 'paused',
  ABORTED: 'aborted',
  DONE: 'done',
  FAILED: 'failed',
});

/** 终态：一经进入即不可改写。 */
export const TERMINAL_TASK_STATES = Object.freeze([
  TASK_STATES.DONE,
  TASK_STATES.FAILED,
  TASK_STATES.ABORTED,
]);

const TERMINAL_SET = new Set(TERMINAL_TASK_STATES);
const STATE_SET = new Set(Object.values(TASK_STATES));

/**
 * 合法迁移表（唯一真源）。未列出的组合一律拒绝。
 *
 * 关键取舍：
 * - `queued` 只能进 `running / failed / aborted`：跳过执行直接 `done` 是「假成功」；
 * - `retrying` 可回 `running`（重试开始），也可 `paused / failed / aborted`；
 * - `paused` 回 `running` 走的是**新一代**执行体（见 resume），不是同一代复活；
 * - 三个终态出口为空数组：终态不可改写在数据结构层面就成立，不靠调用方自觉。
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  [TASK_STATES.QUEUED]: Object.freeze([TASK_STATES.RUNNING, TASK_STATES.FAILED, TASK_STATES.ABORTED]),
  [TASK_STATES.RUNNING]: Object.freeze([
    TASK_STATES.RETRYING, TASK_STATES.PAUSED, TASK_STATES.DONE, TASK_STATES.FAILED, TASK_STATES.ABORTED,
  ]),
  [TASK_STATES.RETRYING]: Object.freeze([
    TASK_STATES.RUNNING, TASK_STATES.PAUSED, TASK_STATES.FAILED, TASK_STATES.ABORTED,
  ]),
  [TASK_STATES.PAUSED]: Object.freeze([TASK_STATES.RUNNING, TASK_STATES.FAILED, TASK_STATES.ABORTED]),
  [TASK_STATES.DONE]: Object.freeze([]),
  [TASK_STATES.FAILED]: Object.freeze([]),
  [TASK_STATES.ABORTED]: Object.freeze([]),
});

/** @param {unknown} state */
export const isTaskState = (state) => typeof state === 'string' && STATE_SET.has(state);

/** @param {unknown} state */
export const isTerminalTaskState = (state) => typeof state === 'string' && TERMINAL_SET.has(state);

/**
 * 判断迁移是否合法（纯函数，便于单测与复用）。
 * 同态迁移视为**非迁移**：返回 false（调用方据此跳过，不重复写状态）。
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
export function canTransition(from, to) {
  if (!isTaskState(from) || !isTaskState(to)) return false;
  if (from === to) return false;
  const allowed = ALLOWED_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

/** checkpoint 持久化节流：每 64 条或每 2000ms */
const CHECKPOINT_EVERY_ENTRIES = 64;
const CHECKPOINT_EVERY_MS = 2000;

/**
 * @typedef {Object} TaskRecord
 * @property {string} id
 * @property {string} label
 * @property {'running'|'paused'|'aborted'|'done'|'failed'} state
 * @property {boolean} resumable
 * @property {number} generation 执行代次：start / resume 各 +1；在途回调捕获创建时代次，代次不符即丢弃
 * @property {AbortController|null} controller 结束态置空（保留记录但不持引用）
 * @property {number} receivedBytes
 * @property {number} totalBytes
 * @property {object|null} checkpoint 最近一次断点清单
 * @property {number} _dirtyEntries checkpoint 脏计数
 * @property {number} _lastFlushAt 最近 flush 时间戳
 */

/**
 * 持久化 adapter 接口（注入）：
 * - save(id, manifest)  持久化断点清单
 * - load(id)            读取断点清单（无则 null）
 * - remove(id)          删除断点清单与半成品
 */
export const memoryAdapter = () => {
  const store = new Map();
  return {
    async save(id, manifest) { store.set(id, JSON.parse(JSON.stringify(manifest))); },
    async load(id) { return store.get(id) ?? null; },
    async remove(id) { store.delete(id); },
  };
};

/** adapter.load 在清单不存在时返回 null（所有实现统一此约定） */
export const ADAPTER_NULL = null;

/** 历史记录上限（与 docs/index.md「最近 200 条结束任务保留展示」对齐）。 */
const TASK_HISTORY_LIMIT = 200;

export class TaskManager {
  /**
   * @param {object} [adapter] 持久化 adapter（默认内存实现，浏览器侧传 OPFS 实现）
   */
  constructor(adapter = memoryAdapter()) {
    this.adapter = adapter;
    /** @type {Map<string, TaskRecord>} */
    this.tasks = new Map();
  }

  /** 结束态记录保留最近 TASK_HISTORY_LIMIT 条，多余的按注册先后淘汰。 */
  pruneTaskHistory() {
    let finished = 0;
    for (const t of this.tasks.values()) {
      if (isTerminalTaskState(t.state)) finished += 1;
    }
    if (finished <= TASK_HISTORY_LIMIT) return;
    for (const [id, t] of this.tasks) {
      if (finished <= TASK_HISTORY_LIMIT) break;
      if (isTerminalTaskState(t.state)) {
        this.tasks.delete(id);
        finished -= 1;
      }
    }
  }

  /**
   * 唯一的**状态写入**通道：先校验迁移，再写状态并维护 controller 生命周期。
   *
   * @param {object} task 任务记录
   * @param {string} to 目标状态
   * @param {{releaseController?: boolean, abortSignal?: boolean}} [opts]
   *   - `releaseController`：置空 controller 引用（所有结束路径与暂停都必须传）；
   *   - `abortSignal`：写入前先 abort 当前 controller（暂停 / 中止的真实取消语义）。
   * @returns {boolean} 是否真的发生了迁移（同态或非法迁移均返回 false）
   * @throws {Error} 目标状态不在集合内，或迁移非法（终态二次改写 / 跳步）
   */
  transition(task, to, opts = {}) {
    if (!task || typeof task !== 'object') return false;
    if (!isTaskState(to)) {
      throw new Error(`TaskManager: 非法目标状态 "${String(to)}"（允许 ${Object.values(TASK_STATES).join('/')}）`);
    }
    const from = task.state;
    if (!isTaskState(from)) {
      throw new Error(`TaskManager: 任务 ${task.id} 处于未知状态 "${String(from)}"`);
    }
    if (from === to) return false;
    if (!canTransition(from, to)) {
      const reason = TERMINAL_SET.has(from) ? '终态不可改写' : '非法状态迁移';
      const err = new Error(`TaskManager: 任务 ${task.id} ${reason} ${from} → ${to}`);
      err.code = 'TASK_STATE_TRANSITION';
      err.stage = 'task-manager';
      err.from = from;
      err.to = to;
      throw err;
    }
    // 先 abort 再改状态：调用方据此可以立刻看到 signal.aborted === true，
    // 而不用等异步落盘完成（旧实现把 abort 放在看起来更「安全」的位置，反而拖慢真实取消）。
    if (opts.abortSignal && task.controller && !task.controller.signal.aborted) {
      try { task.controller.abort(); } catch { /* 已中止 */ }
    }
    task.state = to;
    if (opts.releaseController) task.controller = null;
    if (isTerminalTaskState(to) || to === TASK_STATES.PAUSED) {
      // 结束态与暂停态都不持有 controller：暂停后 resume 会走新一代。
      task.controller = null;
    }
    return true;
  }

  /**
   * 注册任务，返回控制面。
   *
   * ## 与 ALLOWED_TRANSITIONS 的关系（2026-12-08，#36 P2-2）
   *
   * `start()` **不是**状态迁移入口，而是「为某个 id 开一次新的执行代次」。这一点以前只写在
   * 代码里、没写进契约，于是它看起来像第三条绕过迁移表的写状态路径：
   * `existing.state === RUNNING` 以外的任何状态（含 DONE / FAILED / ABORTED）都被**静默**覆盖重建。
   *
   * 现在把这条契约写明并做到可观察：
   * - `RUNNING` ⇒ 抛错（同一 id 不允许两个执行体并发跑）；
   * - 三个**终态** ⇒ 视为「显式重跑」：先**退休**旧记录（从表里移除，不留幽灵），
   *   代次继续 +1，并记一条 debug。终态「不可改写」仍然成立 —— 旧记录没有被改成 running，
   *   它是被移除、再由新代次重新登记；
   * - `queued / retrying / paused` ⇒ 同一 id 的重新登记（暂停后重跑走的是新代次，
   *   断点仍在 adapter 里，由 `resume()` 读回），同样记 debug。
   *
   * @param {string} id
   * @param {string} label
   * @param {object} [options]
   * @param {boolean} [options.resumable=false] 是否支持断点续传
   * @param {number} [options.totalBytes=0] 预估总量（Content-Length 或 totalEntries）
   * @param {boolean} [options.defer=false] 以 `queued` 登记而不立即开始（批量队列用），
   *   随后由调用方 `markRunning(id)` 进入 `running`。
   * @returns {{ signal: AbortSignal, onCheckpoint: function(object): Promise<void>, setPauseCheckpoint: function(object): Promise<boolean> }}
   */
  start(id, label, { resumable = false, totalBytes = 0, defer = false } = {}) {
    const existing = this.tasks.get(id);
    if (existing && existing.state === TASK_STATES.RUNNING) {
      throw new Error(`TaskManager: 任务 ${id} 已在运行`);
    }
    if (existing) {
      const previous = existing.state;
      if (isTerminalTaskState(previous)) {
        // 终态记录只被**退休**，不被改写：不留幽灵记录（否则 pruneTaskHistory 不淘汰它，
        // 断点也永远清不掉），也不违反「终态不可改写」。
        this.tasks.delete(id);
        logger.debug?.(`[task-manager] ${id} 终态 ${previous} 被显式重跑：旧记录已退休，开新代次`);
      } else {
        logger.debug?.(`[task-manager] ${id} 由 ${previous} 重新登记为新代次（断点仍由 resume() 读回）`);
      }
    }
    const controller = new AbortController();
    // 每次启动（含续传重跑）推进一代：旧执行体的在途回调捕获的是旧 generation，写盘前被丢弃。
    const generation = (existing?.generation || 0) + 1;
    this.pruneTaskHistory();
    const task = {
      id,
      label,
      state: defer ? TASK_STATES.QUEUED : TASK_STATES.RUNNING,
      resumable,
      generation,
      controller,
      receivedBytes: 0,
      totalBytes,
      checkpoint: null,
      _dirtyEntries: 0,
      _lastFlushAt: 0,
      // 快照水位：_dirtyVersion 每接受一次 checkpoint 自增；_flushedVersion 记录已落盘水位。
      // 脏计数由「水位差」推导，而不是落盘后直接清零 —— 否则落盘期间到达的进度回调
      // 会被这次 flush 一并清掉（丢节流窗口 = 每次进度都重写一次盘）。
      _dirtyVersion: 0,
      _flushedVersion: 0,
      // 单任务写串行链：onCheckpoint / pause / setPauseCheckpoint / abort / complete / fail
      // 对同一 id 的持久化必须按**入口顺序**执行。并发写会让「暂停落盘」与「迟到进度落盘」
      // 互相覆盖，甚至让 abort 清理后的断点被复活。
      _writeChain: Promise.resolve(),
    };
    this.tasks.set(id, task);
    return {
      signal: controller.signal,
      /**
       * 任务执行体推进断点清单：节流持久化（每 64 条或 2s；force=true 立即落盘）
       * @param {object} manifest 断点清单（如 { receivedBytes, opfsName } 或 { doneEntries }）
       * @param {{force?: boolean, bytes?: number}} [opts]
       */
      onCheckpoint: async (manifest, opts = {}) => {
        const task = this.tasks.get(id);
        // 代次隔离：暂停后续传重跑会起新代，旧执行体的在途回调即使拿到同一 id 也不得覆盖新断点。
        if (!task || task.state !== TASK_STATES.RUNNING || task.generation !== generation) return;
        if (typeof opts.bytes === 'number') task.receivedBytes = opts.bytes;
        task.checkpoint = manifest;
        task._dirtyVersion += 1;
        task._dirtyEntries += 1;
        const now = Date.now();
        if (opts.force
          || task._dirtyEntries >= CHECKPOINT_EVERY_ENTRIES
          || (task._dirtyEntries > 0 && now - task._lastFlushAt >= CHECKPOINT_EVERY_MS)) {
          const flushedVersion = task._dirtyVersion;
          // **受理即推进窗口**：慢盘上一次 save 可能挂几秒，若等落盘完成才清账，
          // 这几秒里的每条进度都会各自再排一次写盘（队列堆积，且每次写的都是同一份快照）。
          // 正确做法是受理时把窗口挪到当前水位，落盘完成后再按真实水位差补账。
          task._lastFlushAt = now;
          task._dirtyEntries = 0;
          try {
            await this._enqueueWrite(task, async () => {
              const current = this.tasks.get(id);
              if (!current || current.generation !== generation) return;
              // 原子交换快照：落盘的是本次受理时的 manifest，不读可变字段。
              await this.adapter.save(id, manifest);
              // 只把**已落盘水位**推进到本次快照；落盘期间新增的脏条目继续留在窗口内。
              current._flushedVersion = Math.max(current._flushedVersion, flushedVersion);
              current._dirtyEntries = Math.max(0, current._dirtyVersion - current._flushedVersion);
            });
          } catch (err) {
            // 后端落盘失败不得中断任务推进；窗口已在受理时推进，这里只记账（避免每条都重试失败写）。
            const current = this.tasks.get(id);
            if (current && current.generation === generation) {
              current._flushedVersion = Math.max(current._flushedVersion, flushedVersion);
              current._dirtyEntries = Math.max(0, current._dirtyVersion - current._flushedVersion);
            }
            logger.warn('[task-manager] 断点节流落盘失败（不影响任务推进）:', err);
          }
        }
      },

      /**
       * 写入**暂停态专用**断点（真增量续传，2026-09-28）。
       *
       * 为什么不复用 `onCheckpoint`：它的 RUNNING 门是**防尾事件**的 —— 暂停之后仍可能有在途的
       * 进度回调到达，若让它们写盘，就会把真正的断点覆盖成陈旧台账（既有用例
       * 「onCheckpoint 在非 running 状态静默丢弃」锁的正是这条保护，**不得**为了本功能拆掉）。
       * 而「真断点」只能**在暂停收尾之后**才存在（半成品 zip 是暂停那一刻才生成的）⇒
       * 给它一条**显式**通道：只在 PAUSED 生效、一次性调用、不被节流窗口吞掉。
       *
       * 失败不改变暂停语义（后端只是可选增强层，`L1-MR-1`）：内存里的 checkpoint 仍可用于本次会话。
       * @param {object} manifest 如 `{ partialOpfsName, target, totalEntries }`
       * @returns {Promise<boolean>} 是否已写入
       */
      setPauseCheckpoint: async (manifest) => {
        const task = this.tasks.get(id);
        if (!task || task.state !== TASK_STATES.PAUSED || task.generation !== generation) return false;
        task.checkpoint = manifest;
        try {
          await this._enqueueWrite(task, async () => {
            // 入队后状态可能已变（用户在中途点了中止）⇒ 写前再核一次，避免复活已清理的断点。
            const current = this.tasks.get(id);
            if (!current || current.state !== TASK_STATES.PAUSED || current.generation !== generation) return;
            await this.adapter.save(id, manifest);
            current._flushedVersion = current._dirtyVersion;
            current._dirtyEntries = 0;
          });
          return true;
        } catch (err) {
          logger.warn('[task-manager] 暂停断点持久化失败（内存断点保留）:', err);
          return false;
        }
      },
    };
  }

  /**
   * 把一次持久化动作排进该任务的**单写队列**。
   *
   * 为什么必须串行：`adapter.save` / `adapter.remove` 都是异步 IO，而调用点有六个
   * （onCheckpoint / setPauseCheckpoint / pause / abort / complete / fail）。
   * 若并发发起，落盘顺序与入口顺序无关 ⇒ 「暂停落盘」可能被更早入队的迟到进度覆盖，
   * 或 `abort` 已清理的断点被在途 save 复活。
   * 前序动作失败不阻断后续动作（队列用 catch 抹平），失败语义仍由各自的 try/catch 上报。
   * @param {object} task
   * @param {function(): Promise<void>} action
   * @returns {Promise<void>}
   */
  _enqueueWrite(task, action) {
    const run = task._writeChain.then(action, action);
    task._writeChain = run.catch(() => {});
    return run;
  }

  /**
   * 暂停：触发 checkpoint 强制落盘 → abort → state=paused
   * 幂等：非 running 状态直接返回 false。
   *
   * ⚠️ 顺序纪律（2026-12-06）：**先置状态并 abort，再异步落盘**。
   * 反过来的话，用户点暂停后要等磁盘 IO 完成才真正停住 Worker/请求——
   * 30 秒级收尾窗口里用户可以再次点「中止」，于是 abort 与 persistPartial 同时写 OPFS，
   * 半成品与断点谁后完成谁生效（非确定）。先 abort 让执行体尽快进入收尾，
   * 落盘仍走单写队列，保证「断点写入」一定晚于更早的在途 save。
   *
   * 断点持久化失败（如 Authority KV 不可用/拒绝）**不得阻断暂停语义**——后端只是可选增强层，
   * 内存中的 checkpoint 仍在，本次会话内续传不受影响（L1-MR-1 / 审计 F-B）。
   * @param {string} id
   * @returns {Promise<boolean>} 是否发生了暂停
   */
  async pause(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    // 幂等：只有 running / retrying 能被暂停；终态与已暂停一律返回 false（不得改写）。
    if (task.state !== TASK_STATES.RUNNING && task.state !== TASK_STATES.RETRYING) return false;
    // 迁移校验 + 置状态 + abort + 释放 controller 在一次同步调用内完成：
    // 必须在任何 await 之前，落盘失败/缓慢都不得让 abort 被跳过（任务实际未暂停）。
    this.transition(task, TASK_STATES.PAUSED, { abortSignal: true, releaseController: true });
    if (!task.checkpoint) return true;
    // **入队前取快照**：入队后要等前序写完成，期间 setPauseCheckpoint 可能已写入更新的断点；
    // 若在动作体内再读 `current.checkpoint`，这次 pause 就会把**更旧**的快照盖回去。
    const manifest = task.checkpoint;
    const generation = task.generation;
    await this._enqueueWrite(task, async () => {
      const current = this.tasks.get(id);
      if (!current || current.generation !== generation) return;
      // 已落盘水位推进到本次快照；await 期间到达的进度落在新窗口，不会被顺手清账。
      const snapshotVersion = current._dirtyVersion;
      current._flushedVersion = Math.max(current._flushedVersion, snapshotVersion);
      current._dirtyEntries = Math.max(0, current._dirtyVersion - current._flushedVersion);
      current._lastFlushAt = Date.now();
      try {
        await this.adapter.save(id, manifest);
      } catch (err) {
        logger.warn('[task-manager] 断点持久化失败，暂停仍生效（内存断点保留）:', err);
      }
    });
    return true;
  }

  /**
   * 把 `queued` / `retrying` / `paused` 的任务真正推进到 `running`。
   *
   * 为什么必须有它：`start(..., { defer: true })` 只登记不执行，若没有显式推进，
   * 队列里的任务会永远停在 `queued`（这正是「入队后再也没动」的一类真实故障）。
   * 非法调用（已是 running、或从终态出发）一律抛错，不静默。
   *
   * @param {string} id
   * @returns {boolean}
   */
  markRunning(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    return this.transition(task, TASK_STATES.RUNNING);
  }

  /**
   * 把 `running` 的任务推进到 `retrying`（失败后等待退避重跑）。
   * 不 abort：重试针对的是「本次尝试已结束」，执行体自身已收敛。
   * @param {string} id
   * @returns {boolean}
   */
  markRetrying(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    return this.transition(task, TASK_STATES.RETRYING);
  }

  /**
   * 中止：abort + 清理断点清单与半成品，state=aborted
   * 幂等：终态直接返回 false（终态不可改写）。
   *
   * 先置状态并 abort（主路径），再尽力清理持久化断点——清理失败不阻断中止。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async abort(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    // 允许从 queued（还没开始就被取消）与 retrying（等待重试时被取消）中止。
    if (isTerminalTaskState(task.state)) return false;
    this.transition(task, TASK_STATES.ABORTED, { abortSignal: true, releaseController: true });
    // 结束态保留记录供 UI 核对，但不再持有 controller / 断点引用（避免长任务与大数据常驻）。
    task.checkpoint = null;
    try {
      await this._enqueueWrite(task, () => this.adapter.remove(id));
    } catch (err) {
      logger.warn('[task-manager] 断点清理失败，中止已生效:', err);
    }
    return true;
  }

  /**
   * 读取断点清单并标记续传（由调用方携带清单重跑任务）。
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async resume(id) {
    const task = this.tasks.get(id);
    if (!task || task.state !== TASK_STATES.PAUSED || !task.resumable) return null;
    // 续传也是新一代：旧执行体的在途回调不得写进本次续传的断点。
    task.generation = (task.generation || 0) + 1;
    // 续传必然重新起执行体：状态回到 running，且必须持有新的 controller
    // （暂停时已置空，旧 controller 也已 abort，不能复用它）。
    this.transition(task, TASK_STATES.RUNNING);
    task.controller = new AbortController();
    const manifest = await this.adapter.load(id);
    return manifest;
  }

  /**
   * 任务完成：清理断点清单，state=done
   * 清理失败不阻断（后端为可选增强层）。终态二次完成一律忽略（不得把 failed 洗成 done）。
   */
  async complete(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (isTerminalTaskState(task.state)) return;
    this.transition(task, TASK_STATES.DONE, { releaseController: true });
    task.checkpoint = null;
    try {
      await this._enqueueWrite(task, () => this.adapter.remove(id));
    } catch (err) {
      logger.warn('[task-manager] 断点清理失败，任务已完成:', err);
    }
  }

  /**
   * 任务失败：可续传任务保留清单（state=failed），不可续传清理
   * 清理失败不阻断（后端为可选增强层）。终态二次失败一律忽略。
   */
  async fail(id, keepCheckpoint = false) {
    const task = this.tasks.get(id);
    if (!task) return;
    if (isTerminalTaskState(task.state)) return;
    this.transition(task, TASK_STATES.FAILED, { releaseController: true, abortSignal: true });
    task.checkpoint = null;
    if (!keepCheckpoint) {
      try {
        await this._enqueueWrite(task, () => this.adapter.remove(id));
      } catch (err) {
        logger.warn('[task-manager] 断点清理失败，任务已标记失败:', err);
      }
    }
  }

  /**
   * @param {string} id
   * @returns {{ state, label, receivedBytes, totalBytes, resumable, generation, checkpoint }|null}
   */
  get(id) {
    const task = this.tasks.get(id);
    if (!task) return null;
    return {
      state: task.state,
      label: task.label,
      receivedBytes: task.receivedBytes,
      totalBytes: task.totalBytes,
      resumable: task.resumable,
      generation: task.generation,
      checkpoint: task.checkpoint,
    };
  }

  /** 列出全部任务摘要（UI 渲染用） */
  list() {
    return [...this.tasks.values()].map((t) => ({
      id: t.id,
      label: t.label,
      state: t.state,
      receivedBytes: t.receivedBytes,
      totalBytes: t.totalBytes,
      resumable: t.resumable,
    }));
  }
}
