import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AMPLITUDE_STEP_TABLE,
  STAIRCASE_PREVIEW_STORAGE_KEY,
  clearStaircaseBrowserCache,
  createClearedRuntimeState,
  createPendingDirectionState,
  evaluate1hAmplitude,
  evaluatePriceTick,
} from '../services/staircaseHedge/strategyEngine';
import { JsonStateStore } from '../services/staircaseHedge/stateStore';
import { HedgeStrategyRunner } from '../services/staircaseHedge/runner';
import { StaircaseSimBridge, STAIRCASE_SIM_STATE_STORAGE_KEY, SEVEN_NODE_LEG_B_PREFIX } from '../services/staircaseHedge/simBridge';
import { StaircaseLiveManager } from '../services/staircaseHedge/liveAdapter';
import {
  DEFAULT_STAIRCASE_CONFIG,
  buildNodeThresholdsFromStartPct,
  calcTotalLegALossU,
  createInitialSevenNodeState,
  runStaircaseTick,
} from '../services/staircaseHedge/sevenNodeCycle';
import {
  DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
  buildSevenNodeParamsFromTier,
  calcAvg1HKlineAmplitude,
  normalizeFourTierVolatilityConfig,
  resolveVolatilityTier,
} from '../services/staircaseHedge/fourTierVolatility';
import {
  applyUnwindToState,
  evaluateHedgeUnwindAndRestore,
  markBaseAsAntiLiqHedge,
} from '../services/staircaseHedge/hedgeUnwindRestore';
import { checkHedgingRules } from '../services/rules/hedging_rules';
import { checkRescueRules } from '../services/rules/rescue_rules';
import { DEFAULT_SETTINGS } from '../config/defaultSettings';
import { PositionSide, type AppSettings, type Position } from '../types';

function createMockLocalStorage(initial: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

async function runStaircaseHedgeVerification() {
  console.log('🧪 ========== 开始执行 StaircaseHedge 边界与清理回归测试 ==========');

  // ------------------------------------------------------------------
  // 1. buildAdoptedMainSnapshot 加权均价聚合 & 1A / 1B / 1C 分支验证
  // ------------------------------------------------------------------
  console.log('\n[测试 1] 加权均价聚合与 1A/1B/1C 防重复开仓验证...');
  const basePending = createPendingDirectionState({
    symbol: 'BTCUSDT',
    slotTotalAmountU: 400,
    maxRounds: 2,
    now: 1000,
  });

  // 1A-i: 多笔同向快照加权均价聚合（忽略反向与无效项）
  const r1aMulti = evaluatePriceTick(basePending, {
    markPrice: 108,
    now: 2000,
    klines1h: [{ high: 102, low: 100 }], // 2% -> 2档
    detectedPositions: {
      longCoins: ['BTCUSDT'],
      longAmountU: 530,
      positions: [
        { direction: 'LONG', entryPrice: 100, qty: 2 }, // 200U
        { direction: 'LONG', entryPrice: 110, qty: 3 }, // 330U -> weighted avg = 530/5 = 106
        { direction: 'SHORT', entryPrice: 999, qty: 10 }, // 反向应忽略
        { direction: 'LONG', entryPrice: 0, qty: 5 }, // 无效价格应忽略
        { direction: 'LONG', entryPrice: 105, qty: 0, amountU: 0 }, // 无效数量应忽略
      ],
    },
  });
  assert.equal(r1aMulti.intents.length, 0, '1A 多笔快照接管不得发出 OPEN_MAIN');
  assert.equal(r1aMulti.nextState.stage, 'RUNNING');
  assert.equal(r1aMulti.nextState.currentDirection, 'LONG');
  assert.ok(r1aMulti.events.includes('AUTO_DETECTED_DIRECTION:LONG'));
  assert.ok(r1aMulti.events.includes('ADOPTED_EXISTING_MAIN:LONG'));
  assert.equal(r1aMulti.nextState.mainPosition?.adoptedFromExisting, true);
  assert.equal(r1aMulti.nextState.mainPosition?.legs.length, 2);
  assert.equal(r1aMulti.nextState.mainPosition?.totalQty, 5);
  assert.equal(r1aMulti.nextState.mainPosition?.totalAmountU, 530);
  assert.ok(Math.abs((r1aMulti.nextState.mainPosition?.avgEntryPrice ?? 0) - 106) < 1e-8);
  // 浮盈峰值按无杠杆真实价格变动计算：(108 - 106) / 106 * 100 ≈ 1.8868%
  assert.ok(Math.abs((r1aMulti.nextState.mainPosition?.peakProfitPct ?? 0) - ((108 - 106) / 106) * 100) < 1e-3);
  assert.equal(r1aMulti.nextState.mainPosition?.peakPrice, 108);

  // 1A-ii: mainSnapshot 优先级高于 positions 数组
  const r1aPriority = evaluatePriceTick(basePending, {
    markPrice: 98,
    now: 2500,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: {
      longCoins: ['BTCUSDT'],
      longAmountU: 150,
      mainSnapshot: { direction: 'LONG', entryPrice: 100, amountU: 150, peakProfitPct: 3.5, peakPrice: 103.5 },
      positions: [{ direction: 'LONG', entryPrice: 999, qty: 100 }],
    },
  });
  assert.equal(r1aPriority.intents.length, 0);
  assert.equal(r1aPriority.nextState.mainPosition?.avgEntryPrice, 100);
  assert.equal(r1aPriority.nextState.mainPosition?.totalAmountU, 150);
  assert.equal(r1aPriority.nextState.mainPosition?.peakProfitPct, 3.5);
  assert.equal(r1aPriority.nextState.mainPosition?.peakPrice, 103.5);

  // 1B: 有同向敞口但缺完整入场快照 -> 保持 WAIT_DIRECTION 并留痕原因，连续多 tick 均不发 OPEN_MAIN
  const r1bFirst = evaluatePriceTick(basePending, {
    markPrice: 99,
    now: 3000,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { shortCoins: ['ETHUSDT'], shortAmountU: 200 },
  });
  assert.equal(r1bFirst.intents.length, 0, '1B 缺快照不得发出 OPEN_MAIN');
  assert.equal(r1bFirst.nextState.stage, 'WAIT_DIRECTION');
  assert.ok(r1bFirst.events.includes('AUTO_DETECTED_DIRECTION:SHORT'));
  assert.ok(r1bFirst.events.includes('WAIT_EXISTING_SNAPSHOT:SHORT'));
  assert.ok(typeof r1bFirst.nextState.lastError === 'string' && r1bFirst.nextState.lastError.includes('SHORT'));

  const r1bSecond = evaluatePriceTick(r1bFirst.nextState, {
    markPrice: 98,
    now: 3500,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { shortCoins: ['ETHUSDT'], shortAmountU: 200 },
  });
  assert.equal(r1bSecond.intents.length, 0, '1B 连续 tick 仍不得发出 OPEN_MAIN');
  assert.equal(r1bSecond.nextState.stage, 'WAIT_DIRECTION');

  // 1C: 显式允许无快照新开局时才生成第 1 阶 OPEN_MAIN
  const r1c = evaluatePriceTick(basePending, {
    markPrice: 100,
    now: 4000,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { longCoins: ['BTCUSDT'], longAmountU: 0, allowOpenWhenNoSnapshot: true },
  });
  assert.equal(r1c.intents.length, 1);
  assert.equal(r1c.intents[0].action, 'OPEN_MAIN');
  assert.equal(r1c.intents[0].direction, 'LONG');
  assert.equal(r1c.intents[0].amountU, 100);
  assert.equal(r1c.nextState.stage, 'RUNNING');
  assert.equal(r1c.nextState.pendingIntents.length, 1);
  assert.ok(r1c.events.includes('OPEN_MAIN_LEG1:LONG'));
  console.log('✅ 测试 1 通过：加权均价聚合、mainSnapshot 优先级、1A/1B/1C 分支全部符合预期');

  // ------------------------------------------------------------------
  // 2. evaluate1hAmplitude 四种状态 & runner.ts 异常降级留痕
  // ------------------------------------------------------------------
  console.log('\n[测试 2] evaluate1hAmplitude 四态及 runner.ts K 线异常降级验证...');
  // LIVE (lookback=2 应仅取最后 2 根: 2% 和 4% -> 均值 3% -> 3档)
  const ampLive = evaluate1hAmplitude(
    [
      { high: 110, low: 100 }, // 10% 被 lookback=2 排除
      { high: 102, low: 100 }, // 2%
      { high: 104, low: 100 }, // 4%
    ],
    2
  );
  assert.equal(ampLive.status, 'LIVE');
  assert.equal(ampLive.degraded, false);
  assert.equal(ampLive.validCount, 2);
  assert.equal(ampLive.avg1hAmplitudePct, 3);
  assert.equal(ampLive.activeStep.step, 3);
  assert.equal(ampLive.notice, null);

  // DEGRADED_EMPTY
  const ampEmptyArr = evaluate1hAmplitude([]);
  assert.equal(ampEmptyArr.status, 'DEGRADED_EMPTY');
  assert.equal(ampEmptyArr.degraded, true);
  assert.equal(ampEmptyArr.activeStep.step, AMPLITUDE_STEP_TABLE[0].step);
  assert.ok(ampEmptyArr.notice?.includes('为空'));
  const ampUndefined = evaluate1hAmplitude(undefined);
  assert.equal(ampUndefined.status, 'DEGRADED_EMPTY');
  assert.equal(ampUndefined.degraded, true);

  // DEGRADED_INVALID
  const ampInvalid = evaluate1hAmplitude([
    { high: 0, low: 0 },
    { high: 95, low: 100 },
    { high: Number.NaN, low: 10 },
  ]);
  assert.equal(ampInvalid.status, 'DEGRADED_INVALID');
  assert.equal(ampInvalid.degraded, true);
  assert.equal(ampInvalid.validCount, 0);
  assert.ok(ampInvalid.notice?.includes('无有效数据'));

  // DEGRADED_FETCH_ERROR
  const ampFetchErr = evaluate1hAmplitude([{ high: 105, low: 100 }], 12, 'ECONNRESET 503');
  assert.equal(ampFetchErr.status, 'DEGRADED_FETCH_ERROR');
  assert.equal(ampFetchErr.degraded, true);
  assert.equal(ampFetchErr.activeStep.step, AMPLITUDE_STEP_TABLE[0].step);
  assert.ok(ampFetchErr.notice?.includes('ECONNRESET 503'));
  console.log('✅ 测试 2 通过：LIVE / DEGRADED_EMPTY / DEGRADED_INVALID / DEGRADED_FETCH_ERROR 全部准确');

  // ------------------------------------------------------------------
  // 3. runner.ts 捕获 getKlines1h 异常降级 + resetAndClear() / clearAll()
  // ------------------------------------------------------------------
  console.log('\n[测试 3] runner.ts 异常降级留痕与磁盘状态安全清理验证...');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'staircase-verify-'));
  try {
    const unrelatedTxt = path.join(tmpDir, 'keep_me.txt');
    const unrelatedJson = path.join(tmpDir, 'positions.json');
    await fs.writeFile(unrelatedTxt, 'untouched', 'utf-8');
    await fs.writeFile(unrelatedJson, '{"keep":true}', 'utf-8');

    const store = new JsonStateStore(tmpDir);
    let capturedError: unknown = null;
    let placeOrderCalled = false;

    const runner = new HedgeStrategyRunner({
      symbol: 'ETHUSDT',
      store,
      onError: (err) => {
        capturedError = err;
      },
      adapter: {
        getMarkPrice: async () => 2000,
        getKlines1h: async () => {
          throw new Error('kline network timeout');
        },
        getSymbolPrecision: async () => ({ qtyStep: 0.001, minQty: 0.001 }),
        getDetectedPositions: async () => ({
          longCoins: ['ETHUSDT'],
          longAmountU: 200,
          positions: [{ direction: 'LONG', entryPrice: 2040, amountU: 200 }],
        }),
        placeOrder: async () => {
          placeOrderCalled = true;
          throw new Error('should not place order');
        },
      },
    });

    await runner.init({ slotTotalAmountU: 400, maxRounds: 2, enabled: true });
    const step = await runner.stepOnce(5000);

    assert.ok(capturedError instanceof Error && capturedError.message.includes('kline network timeout'));
    assert.equal(placeOrderCalled, false, '接管已有仓位时不得下单');
    assert.equal(step.reports.length, 0);
    assert.equal(step.state.amplitudeStatus, 'DEGRADED_FETCH_ERROR');
    assert.equal(step.state.amplitudeDegraded, true);
    assert.ok(step.state.amplitudeNotice?.includes('kline network timeout'));
    assert.ok(step.events.includes('AMPLITUDE_DEGRADED:DEGRADED_FETCH_ERROR'));
    assert.ok(step.events.includes('ADOPTED_EXISTING_MAIN:LONG'));
    assert.equal(step.state.mainPosition?.adoptedFromExisting, true);

    // 另存其他币种文件，验证 resetAndClear() 只删 ETHUSDT
    await store.save(createClearedRuntimeState('SOLUSDT', 10));
    await store.save(createClearedRuntimeState('BNBUSDT', 10));

    await runner.resetAndClear();
    assert.equal(runner.getState(), null);
    assert.equal(await store.load('ETHUSDT'), null);
    assert.ok(await store.load('SOLUSDT'), 'resetAndClear 不得误删其他币种');
    assert.ok(await store.load('BNBUSDT'), 'resetAndClear 不得误删其他币种');

    // 验证 clearAll() 只删 hedge_state_*.json，绝不误删无关文件
    const removed = await store.clearAll();
    assert.deepEqual(removed.sort(), ['BNBUSDT', 'SOLUSDT']);
    assert.equal(await fs.readFile(unrelatedTxt, 'utf-8'), 'untouched');
    assert.equal(await fs.readFile(unrelatedJson, 'utf-8'), '{"keep":true}');
    console.log('✅ 测试 3 通过：runner 异常降级、resetAndClear() 与 clearAll() 均严格隔离无误删');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------
  // 4. clearStaircaseBrowserCache() 仅清理本模块前缀键
  // ------------------------------------------------------------------
  console.log('\n[测试 4] clearStaircaseBrowserCache() 浏览器缓存精准清理验证...');
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as { window?: unknown }).window;
  const mockStorage = createMockLocalStorage({
    [STAIRCASE_PREVIEW_STORAGE_KEY]: '{"slot":400}',
    staircase_hedge_tmp_BTCUSDT: '{"round":1}',
    trading_settings: '{"safe":true}',
    positions_cache: '[{"symbol":"BTC"}]',
    my_staircase_note: 'keep-this-key',
  });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  try {
    clearStaircaseBrowserCache();
    const after = mockStorage.snapshot();
    assert.equal(after[STAIRCASE_PREVIEW_STORAGE_KEY], undefined);
    assert.equal(after.staircase_hedge_tmp_BTCUSDT, undefined);
    assert.equal(after.trading_settings, '{"safe":true}');
    assert.equal(after.positions_cache, '[{"symbol":"BTC"}]');
    assert.equal(after.my_staircase_note, 'keep-this-key');
    console.log('✅ 测试 4 通过：仅移除阶梯防爆专属缓存键，其余键 100% 保留');
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }

  // ------------------------------------------------------------------
  // 5. 互斥停用模块 2 防爆对冲 & 模块 3 旧救赎交接验证
  // ------------------------------------------------------------------
  console.log('\n[测试 5] 互斥停用模块 2 通用对冲与 rescue_rules 交接验证...');
  const option3Settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    hedging: {
      ...DEFAULT_SETTINGS.hedging,
      enabled: true,
      triggerLossEnabled: true,
      triggerLossPercent: 1.0,
      minPosition: 10,
    },
    stopLoss: {
      ...DEFAULT_SETTINGS.stopLoss,
      hedgeProfitClear: false,
      callbackProfitClear: false,
      amputationEnabled: false,
      staircaseAntiLiqEnabled: true,
      staircaseMaxRounds: 2,
    },
  };
  const sampleLossPos: Position = {
    symbol: 'BTCUSDT',
    side: PositionSide.LONG,
    amount: 1,
    initialAmount: 1,
    entryPrice: 100,
    markPrice: 95,
    liquidationPrice: 50,
    unrealizedPnL: -5,
    unrealizedPnLPercentage: -5,
    entryId: 'MAIN_1',
    entryTime: 1000,
    leverage: 20,
    isHedged: false,
  };
  let legacyHedgeCalled = false;
  assert.equal(
    checkHedgingRules(sampleLossPos, option3Settings, () => {
      legacyHedgeCalled = true;
    }),
    false,
    '开启 Option 3 时模块 2 必须停用'
  );
  assert.equal(legacyHedgeCalled, false);

  let legacyRescueCalled = false;
  assert.equal(
    checkRescueRules(
      sampleLossPos,
      [sampleLossPos],
      option3Settings,
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; }
    ),
    false,
    '开启 Option 3 时旧 rescue_rules 方案 2/3/4 必须交接跳过'
  );
  assert.equal(legacyRescueCalled, false);

  // 关闭 Option 3 时，模块 2 恢复原有触发行为（防回归）
  const legacySettings: AppSettings = {
    ...option3Settings,
    stopLoss: { ...option3Settings.stopLoss, staircaseAntiLiqEnabled: false, callbackProfitClear: true },
  };
  let normalHedgeCalled = false;
  assert.equal(
    checkHedgingRules(sampleLossPos, legacySettings, () => {
      normalHedgeCalled = true;
    }),
    true,
    '关闭 Option 3 时模块 2 必须保持原有行为'
  );
  assert.equal(normalHedgeCalled, true);
  console.log('✅ 测试 5 通过：模块 2 / rescue_rules 互斥交接与防回归均通过');

  // ------------------------------------------------------------------
  // 6. StaircaseSimBridge 缓存隔离与 resetAll() 清理验证
  // ------------------------------------------------------------------
  console.log('\n[测试 6] StaircaseSimBridge 模拟盘接管与 resetAll() 缓存隔离验证...');
  const bridge = new StaircaseSimBridge({
    getKlines1h: () => [{ high: 101, low: 100 }],
    persistToStorage: false,
  });
  const initSimPos: Position[] = [
    {
      symbol: 'BTCUSDT',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'SIM_MAIN_1',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    },
  ];
  const noopActions = {
    openHedge: () => true,
    closeHedge: () => true,
    closeMain: () => true,
    closePair: () => true,
    addMainLeg: () => null,
    reverseOpenMain: () => null,
  };
  const adopted6 = bridge.stepSymbol({
    symbol: 'BTCUSDT',
    sameSymbolPositions: initSimPos,
    markPrice: 100,
    slotTotalAmountU: 100,
    enabled: true,
    now: 1000,
    actions: noopActions,
  });
  assert.ok(adopted6?.events.includes('ADOPTED_SEVEN_NODE_A:LONG'));
  assert.equal(adopted6?.state.sevenNodeState?.currentNode, 0);
  assert.equal(adopted6?.state.sevenNodeState?.legA.tag, 'NORMAL');

  const prevWin2 = (globalThis as { window?: unknown }).window;
  const hadWin2 = 'window' in globalThis;
  const mockSt2 = createMockLocalStorage({
    [STAIRCASE_SIM_STATE_STORAGE_KEY]: '{"BTCUSDT":{}}',
    keep_unrelated: 'yes',
  });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockSt2 },
    configurable: true,
    writable: true,
  });
  try {
    bridge.resetAll();
    assert.equal(bridge.getSymbolState('BTCUSDT'), null);
    assert.equal(mockSt2.getItem(STAIRCASE_SIM_STATE_STORAGE_KEY), null);
    assert.equal(mockSt2.getItem('keep_unrelated'), 'yes');
  } finally {
    if (hadWin2) Object.defineProperty(globalThis, 'window', { value: prevWin2, configurable: true, writable: true });
    else delete (globalThis as { window?: unknown }).window;
  }
  console.log('✅ 测试 6 通过：模拟盘 7 节点接管与 resetAll() 精准清理正常');

  // ------------------------------------------------------------------
  // 7. StaircaseLiveManager 实盘适配层初始化与隔离清理验证
  // ------------------------------------------------------------------
  console.log('\n[测试 7] StaircaseLiveManager 实盘适配层基础验证...');
  const liveTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'staircase-live-'));
  try {
    const liveMgr = new StaircaseLiveManager({
      baseDir: liveTmp,
      client: {
        fetchMarkPrice: async () => 100,
        fetchKlines1h: async () => [],
        fetchSymbolPrecision: async () => ({ qtyStep: 0.001, minQty: 0.001 }),
        fetchDetectedPositions: async () => ({ longCoins: ['BTCUSDT'], longAmountU: 100, positions: [{ direction: 'LONG', entryPrice: 100, amountU: 100 }] }),
        submitOrder: async () => { throw new Error('must not submit during adopt'); },
      },
    });
    const runner = await liveMgr.ensureRunner({ symbol: 'BTCUSDT', slotTotalAmountU: 400, maxRounds: 2, enabled: true });
    const liveStep = await runner.stepOnce(9000);
    assert.equal(liveStep.state.amplitudeStatus, 'DEGRADED_EMPTY');
    assert.equal(liveStep.state.mainPosition?.adoptedFromExisting, true);
    assert.deepEqual(liveMgr.getStatus().activeSymbols, ['BTCUSDT']);
    await liveMgr.resetAll();
    assert.deepEqual(liveMgr.getStatus().activeSymbols, []);
    console.log('✅ 测试 7 通过：liveAdapter / StaircaseLiveManager 初始化、接管、空 K 线降级与清理正常');
  } finally {
    await fs.rm(liveTmp, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------
  // 8. 4A 防越界接管正常盈利主仓 & 4B 阶梯比例（1/4 起递进）对冲金额验证
  // ------------------------------------------------------------------
  console.log('\n[测试 8] 4A 禁止越界平既有盈利主仓 & 4B 阶梯比例(1/4->4/4)验证...');
  const adopt100 = createPendingDirectionState({
    symbol: 'TOWNSUSDT',
    slotTotalAmountU: 100,
    maxRounds: 2,
    now: 1000,
  });
  const adoptedStep = evaluatePriceTick(adopt100, {
    markPrice: 100,
    now: 1100,
    klines1h: [{ high: 101, low: 100 }], // 1% -> 1档(触发-1% / 止盈+2% / 回调0.5%)
    detectedPositions: {
      longCoins: ['TOWNSUSDT'],
      longAmountU: 100,
      positions: [{ direction: 'LONG', entryPrice: 100, amountU: 100 }],
    },
  });
  assert.equal(adoptedStep.nextState.mainPosition?.adoptedFromExisting, true);
  assert.equal(adoptedStep.nextState.completedRounds, 0);

  // 8A: 未对冲的既有盈利主仓冲至 +4% 后回撤至 +2.5%，4A 不得越界平仓
  const winPeak = evaluatePriceTick(adoptedStep.nextState, {
    markPrice: 104,
    now: 1200,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winPeak.intents.length, 0);
  const winPullback = evaluatePriceTick(winPeak.nextState, {
    markPrice: 102.5,
    now: 1300,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winPullback.intents.length, 0, '4A 不得越界接管平掉未对冲/未换仓的既有正常盈利主仓');
  assert.ok(winPullback.events.includes('HOLD_MAIN'));
  assert.equal(winPullback.nextState.completedRounds, 0);

  // 8B: 同一既有主仓若曾触发过对冲（hedgeTriggeredAtLossPct 已留痕），仍可由 4A 回调止盈出局
  const hedgedHistoryState = {
    ...winPeak.nextState,
    mainPosition: {
      ...winPeak.nextState.mainPosition!,
      hedgeTriggeredAtLossPct: 1.2,
    },
  };
  const winExitAfterHedge = evaluatePriceTick(hedgedHistoryState, {
    markPrice: 102.5,
    now: 1350,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winExitAfterHedge.intents.length, 1);
  assert.equal(winExitAfterHedge.intents[0].action, 'CLOSE_MAIN');
  assert.ok(winExitAfterHedge.events.includes('MAIN_TP_PULLBACK_EXIT'));

  // 8C: 4B 阶梯比例（1/4 -> 2/4 -> 3/4 -> 4/4）递进验证（100U 槽位 -> 25/50/75/100）
  const expectedAmounts = [25, 50, 75, 100];
  for (let legCount = 1; legCount <= 4; legCount++) {
    const legs = Array.from({ length: legCount }, (_, i) => ({
      legIndex: i + 1,
      entryPrice: 100,
      qty: 0.25,
      amountU: 25,
      openedAt: 1000 + i,
    }));
    const stateN = {
      ...adoptedStep.nextState,
      mainPosition: {
        ...adoptedStep.nextState.mainPosition!,
        legs,
        totalQty: legCount * 0.25,
        totalAmountU: legCount * 25,
        avgEntryPrice: 100,
      },
    };
    const dropPrice = 100 - (legCount + 0.2); // 超过 activeStep.triggerLossPct * legCount
    const resN = evaluatePriceTick(stateN, {
      markPrice: dropPrice,
      now: 2000 + legCount,
      klines1h: [{ high: 101, low: 100 }],
    });
    assert.equal(resN.intents.length, 1);
    assert.equal(resN.intents[0].action, 'OPEN_HEDGE');
    assert.equal(resN.intents[0].amountU, expectedAmounts[legCount - 1], `第 ${legCount} 阶对冲金额应为 ${expectedAmounts[legCount - 1]}U`);
    assert.ok(resN.intents[0].reason.includes(`第 ${legCount}/4 阶`));
  }

  console.log('✅ 测试 8A-8C 通过：strategyEngine 4A 防越界接管与 4B 阶梯比例对冲均通过');

  // ------------------------------------------------------------------
  // 9. 解套清退还原（hedgeUnwindRestore 独立函数校验）
  // ------------------------------------------------------------------
  console.log('\n[测试 9] 解套清退还原独立函数 feeBufferU 与 qtyStep 精度校验...');
  const base9 = {
    initialQty: 0.1,
    currentQty: 0.3,
    avgEntryPrice: 100,
    originalPnlU: 0.2,
    addedBasePnlU: 0.1,
    positionTag: 'ANTI_LIQ_HEDGE' as const,
  };
  const hedge9 = { active: true, hedgeQty: 0.1, hedgeLossU: 0.26 };
  const dPass = evaluateHedgeUnwindAndRestore({ base: base9, hedge: hedge9, qtyStep: 0.01 });
  assert.equal(dPass.action, 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL');
  assert.equal(dPass.addedBaseCloseQty, 0.2);
  const dBuffered = evaluateHedgeUnwindAndRestore({ base: base9, hedge: hedge9, feeBufferU: 0.1 });
  assert.equal(dBuffered.action, 'HOLD');
  const applied = applyUnwindToState(base9, hedge9, dPass);
  assert.equal(applied.nextBase.positionTag, 'NORMAL');
  assert.equal(markBaseAsAntiLiqHedge(applied.nextBase).positionTag, 'ANTI_LIQ_HEDGE');
  console.log('✅ 测试 9 通过：hedgeUnwindRestore 精度与缓冲保护校验通过');

  // ------------------------------------------------------------------
  // 10. 7 节点独立原 A / 原 B 子账本模型全覆盖测试 + 模拟盘闭环验证
  // ------------------------------------------------------------------
  console.log('\n[测试 10] 7 节点顺序触发、急跌跳节点、防双倍负债、节点5/7等量还原、续跌全平重开与多空对称验证...');

  // 10A: 做多 1~7 节点顺序推进 + 防双倍负债 + 加权均价校验
  let sL = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const longPrices = [96, 92.8, 92, 88.8, 88, 84.8, 84];
  const expectedA = [75, 75, 50, 50, 25, 25, 0];
  const expectedB = [0, 25, 25, 50, 50, 100, 100];
  const expectedH = [25, 25, 50, 50, 75, 75, 100];
  for (let i = 0; i < 7; i++) {
    const r = runStaircaseTick(sL, longPrices[i], DEFAULT_STAIRCASE_CONFIG);
    sL = r.nextState;
    assert.equal(sL.currentNode, i + 1, `节点 ${i + 1} 编号应正确`);
    assert.equal(sL.legA.amountU, expectedA[i], `节点 ${i + 1} 原A金额应为 ${expectedA[i]}`);
    assert.equal(sL.legB.amountU, expectedB[i], `节点 ${i + 1} 原B金额应为 ${expectedB[i]}`);
    assert.equal(sL.hedge.amountU, expectedH[i], `节点 ${i + 1} 对冲金额应为 ${expectedH[i]}`);
    assert.equal(sL.legA.tag, 'ANTI_LIQ_HEDGE');
  }
  // 核验防双倍负债：realizedCutLossU = 1 + 2 + 3 + 4 = 10U，debtAmountU = 10U，totalLegALossU 必须严格为 10U 而非 20U！
  assert.ok(Math.abs(sL.legA.realizedCutLossU - 10) < 1e-6, `累计砍仓实亏应为 10U，实际 ${sL.legA.realizedCutLossU}`);
  assert.ok(Math.abs(sL.legA.debtAmountU - 10) < 1e-6, `负债镜像应为 10U`);
  assert.ok(Math.abs(calcTotalLegALossU(sL.legA) - 10) < 1e-6, `防双倍负债：总亏损必须仅计一次 (10U)`);
  // 核验原 B 加权均价：25@92.8 + 25@88.8 + 50@84.8
  const expectedBQty = 25 / 92.8 + 25 / 88.8 + 50 / 84.8;
  const expectedBAvg = 100 / expectedBQty;
  assert.ok(Math.abs(sL.legB.avgEntryPrice - expectedBAvg) < 1e-6, '原B加权均价必须精确');

  // 10B: 急跌跳节点补齐（100 直接跳至 91 / -9%，必须依次触发节点 1 -> 2 -> 3 不漏节点）
  const jumpInit = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const jumpRes = runStaircaseTick(jumpInit, 91, DEFAULT_STAIRCASE_CONFIG);
  assert.deepEqual(jumpRes.decisions.map((d) => d.nodeTriggered), [1, 2, 3]);
  assert.equal(jumpRes.nextState.currentNode, 3);
  assert.equal(jumpRes.nextState.legA.amountU, 50);
  assert.equal(jumpRes.nextState.legB.amountU, 25);
  assert.equal(jumpRes.nextState.hedge.amountU, 50);

  // 10C: 节点 5 等量（75U vs 75U）自动识别回到原 A 开仓价 -> 清对冲、补足原 A 至 100U、标回 NORMAL 且清零旧亏损
  let s5 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [96, 92.8, 92, 88.8, 88]) s5 = runStaircaseTick(s5, p).nextState;
  assert.equal(s5.currentNode, 5);
  assert.equal(s5.legA.amountU + s5.legB.amountU, 75);
  assert.equal(s5.hedge.amountU, 75);
  const r5Restore = runStaircaseTick(s5, 100);
  assert.equal(r5Restore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(r5Restore.nextState.currentNode, 0);
  assert.equal(r5Restore.nextState.legA.amountU, 100);
  assert.equal(r5Restore.nextState.legB.amountU, 0);
  assert.equal(r5Restore.nextState.hedge.amountU, 0);
  assert.equal(r5Restore.nextState.legA.tag, 'NORMAL');
  assert.equal(r5Restore.nextState.legA.realizedCutLossU, 0);
  assert.equal(r5Restore.nextState.legA.debtAmountU, 0);

  // 10D: 节点 7 等量（100U vs 100U）回到原 A 开仓价 -> 清 100U 对冲、原 B 晋升为 NORMAL 原 A 且清零旧负债
  const r7Restore = runStaircaseTick(sL, 100);
  assert.equal(r7Restore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(r7Restore.nextState.currentNode, 0);
  assert.equal(r7Restore.nextState.legA.amountU, 100);
  assert.equal(r7Restore.nextState.legA.tag, 'NORMAL');
  assert.equal(r7Restore.nextState.legA.realizedCutLossU, 0);
  assert.equal(r7Restore.nextState.legA.debtAmountU, 0);
  assert.equal(r7Restore.nextState.legB.amountU, 0);
  assert.equal(r7Restore.nextState.hedge.amountU, 0);

  // 10E: 节点 7 续跌冲高后回调 >= 5% 且盈利 > 10U * 1.05 -> 全平并按新价格重建 100U 原 A
  const s7Peak = runStaircaseTick(sL, 70); // 对冲大幅盈利 > 10.5U，刷新 peakProfitU
  assert.equal(s7Peak.decisions[0].action, 'HOLD');
  const s7Clear = runStaircaseTick(s7Peak.nextState, 72.5); // 盈利自高点回撤 > 5%，仍远超 10.5U
  assert.equal(s7Clear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');
  assert.equal(s7Clear.nextState.currentNode, 0);
  assert.equal(s7Clear.nextState.legA.amountU, 100);
  assert.equal(s7Clear.nextState.legA.entryPrice, 72.5);
  assert.equal(s7Clear.nextState.legA.debtAmountU, 0);
  assert.equal(s7Clear.nextState.legA.realizedCutLossU, 0);
  assert.equal(s7Clear.nextState.legA.tag, 'NORMAL');
  assert.equal(s7Clear.nextState.hedge.amountU, 0);

  // 10F: 做空（SHORT）完全对称性验证（+4%, +7.2%, +8%, +11.2%, +12%, +15.2%, +16%，续涨冲高回落全平重开）
  let sS = createInitialSevenNodeState({ side: 'SHORT', baseAmountU: 100, entryPrice: 100 });
  for (const p of [104, 107.2, 108, 111.2, 112, 115.2, 116]) {
    sS = runStaircaseTick(sS, p).nextState;
  }
  assert.equal(sS.currentNode, 7);
  assert.equal(sS.legA.amountU, 0);
  assert.equal(sS.legB.amountU, 100);
  assert.equal(sS.hedge.amountU, 100);
  assert.ok(Math.abs(calcTotalLegALossU(sS.legA) - 10) < 1e-6);
  const sSPeak = runStaircaseTick(sS, 132);
  const sSClear = runStaircaseTick(sSPeak.nextState, 129);
  assert.equal(sSClear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');
  assert.equal(sSClear.nextState.side, 'SHORT');
  assert.equal(sSClear.nextState.legA.entryPrice, 129);
  assert.equal(sSClear.nextState.legA.tag, 'NORMAL');

  // 10G: StaircaseSimBridge 模拟盘 7 节点全闭环（独立 A / B / Hedge 持仓对象隔离）
  const bridge7 = new StaircaseSimBridge({
    getKlines1h: () => [{ high: 101, low: 100 }],
    persistToStorage: false,
  });
  let sim7: Position[] = [
    {
      symbol: 'SOLUSDT',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'SOL_A_1',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    },
  ];
  let bSeq = 1;
  const actions7 = {
    openHedge: (mainPos: Position, hedgeSide: PositionSide, amountU: number, execPrice: number) => {
      const existingH = sim7.find((p) => p.side === hedgeSide && p.amount > 0);
      const addQty = amountU / execPrice;
      if (existingH) {
        const totalQty = existingH.amount + addQty;
        existingH.entryPrice = (existingH.amount * existingH.entryPrice + addQty * execPrice) / totalQty;
        existingH.amount = totalQty;
        existingH.cost_usdt = (existingH.cost_usdt || 0) + amountU;
        return true;
      }
      sim7.push({
        symbol: mainPos.symbol,
        side: hedgeSide,
        amount: addQty,
        initialAmount: addQty,
        entryPrice: execPrice,
        markPrice: execPrice,
        liquidationPrice: 150,
        unrealizedPnL: 0,
        unrealizedPnLPercentage: 0,
        entryId: 'SOL_H_1',
        entryTime: Date.now(),
        mainPositionId: mainPos.entryId,
        cost_usdt: amountU,
        leverage: 20,
      });
      return true;
    },
    closeHedge: (hedgePos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== hedgePos.entryId);
      return true;
    },
    closeMain: (mainPos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId);
      return true;
    },
    closePair: (mainPos: Position, hedgePos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId && p.entryId !== hedgePos.entryId);
      return true;
    },
    addMainLeg: () => null,
    reverseOpenMain: () => null,
    cutMainA: (mainPos: Position, cutAmountU: number, execPrice: number) => {
      const curU = mainPos.cost_usdt || mainPos.amount * mainPos.entryPrice;
      const cutU = Math.min(curU, cutAmountU);
      const cutQty = mainPos.amount * (cutU / curU);
      mainPos.amount -= cutQty;
      mainPos.cost_usdt = Math.max(0, curU - cutU);
      if (mainPos.amount <= 1e-6) {
        sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId);
      }
      return { filledQty: cutQty, avgPrice: execPrice, filledAmountU: cutU };
    },
    openOrAddSubLedgerB: (sym: string, side: PositionSide, addAmountU: number, execPrice: number, reason: string) => {
      const addQty = addAmountU / execPrice;
      const existingB = sim7.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX));
      if (existingB) {
        const totalQty = existingB.amount + addQty;
        existingB.entryPrice = (existingB.amount * existingB.entryPrice + addQty * execPrice) / totalQty;
        existingB.amount = totalQty;
        existingB.cost_usdt = (existingB.cost_usdt || 0) + addAmountU;
        return { filledQty: addQty, avgPrice: execPrice, filledAmountU: addAmountU };
      }
      sim7.push({
        symbol: sym,
        side,
        amount: addQty,
        initialAmount: addQty,
        entryPrice: execPrice,
        markPrice: execPrice,
        liquidationPrice: 50,
        unrealizedPnL: 0,
        unrealizedPnLPercentage: 0,
        entryId: `${SEVEN_NODE_LEG_B_PREFIX}${bSeq++}`,
        entryTime: Date.now(),
        cost_usdt: addAmountU,
        leverage: 20,
        triggerReason: reason,
      });
      return { filledQty: addQty, avgPrice: execPrice, filledAmountU: addAmountU };
    },
    mergeBIntoMainA: (_sym: string, _side: PositionSide, mainPos: Position | null, legBPos: Position | null, restoreU: number | null, promoteB: boolean, execPrice: number) => {
      if (promoteB && legBPos) {
        legBPos.entryId = 'SOL_PROMOTED_A';
        sim7 = sim7.filter((p) => !mainPos || p.entryId !== mainPos.entryId);
        return true;
      }
      if (mainPos && legBPos) {
        const totalQty = mainPos.amount + legBPos.amount;
        mainPos.entryPrice = (mainPos.amount * mainPos.entryPrice + legBPos.amount * legBPos.entryPrice) / totalQty;
        mainPos.amount = totalQty;
        mainPos.cost_usdt = (mainPos.cost_usdt || 0) + (legBPos.cost_usdt || 0);
        sim7 = sim7.filter((p) => p.entryId !== legBPos.entryId);
      }
      if (mainPos && restoreU && restoreU > 0) {
        const q = restoreU / execPrice;
        mainPos.amount += q;
        mainPos.cost_usdt = (mainPos.cost_usdt || 0) + restoreU;
      }
      return true;
    },
    fullClearAndReopenA: (sym: string, side: PositionSide, reopenAmountU: number, execPrice: number) => {
      sim7 = [
        {
          symbol: sym,
          side,
          amount: reopenAmountU / execPrice,
          initialAmount: reopenAmountU / execPrice,
          entryPrice: execPrice,
          markPrice: execPrice,
          liquidationPrice: 35,
          unrealizedPnL: 0,
          unrealizedPnLPercentage: 0,
          entryId: 'SOL_REOPEN_A',
          entryTime: Date.now(),
          cost_usdt: reopenAmountU,
          leverage: 20,
        },
      ];
      return true;
    },
  };

  bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 100, slotTotalAmountU: 100, enabled: true, now: 1000, actions: actions7 });
  // 急跌至 91（同时跨越节点 1、2、3），必须同时存在独立 A(50U)、独立 B(25U)、对冲(50U) 共 3 条持仓记录！
  const rJump = bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 91, slotTotalAmountU: 100, enabled: true, now: 2000, actions: actions7 });
  assert.equal(rJump?.state.sevenNodeState?.currentNode, 3);
  assert.equal(sim7.length, 3, '节点 3 后 A/B/Hedge 必须为 3 条独立子账本持仓');
  assert.equal(sim7.find((p) => p.entryId === 'SOL_A_1')?.cost_usdt, 50);
  assert.equal(sim7.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX))?.cost_usdt, 25);
  assert.equal(sim7.find((p) => p.entryId === 'SOL_H_1')?.cost_usdt, 50);
  // 继续推进至节点 7，原 A 归零移除，剩余 B(100U) 与 Hedge(100U)
  for (const p of [89, 88, 85, 84]) {
    bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: p, slotTotalAmountU: 100, enabled: true, now: 3000 + p, actions: actions7 });
  }
  assert.equal(sim7.length, 2, '节点 7 后原 A 应归零移除，仅余 B(100U) 与 Hedge(100U)');
  assert.equal(bridge7.getSymbolState('SOLUSDT')?.sevenNodeState?.currentNode, 7);
  // 续跌冲高至 70 再回调至 72.5 -> 全平重开新 A
  bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 70, slotTotalAmountU: 100, enabled: true, now: 5000, actions: actions7 });
  const rReopen = bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 72.5, slotTotalAmountU: 100, enabled: true, now: 6000, actions: actions7 });
  assert.ok(rReopen?.events.includes('NODE_7:FULL_CLEAR_AND_REOPEN_A'));
  assert.equal(sim7.length, 1);
  assert.equal(sim7[0].entryId, 'SOL_REOPEN_A');
  assert.equal(sim7[0].cost_usdt, 100);
  assert.equal(rReopen?.state.sevenNodeState?.legA.tag, 'NORMAL');

  // 10G: 自定义起始亏损比例、12根1H平均振幅范围、缓冲与回调阈值校验
  const defTh = buildNodeThresholdsFromStartPct(4);
  assert.deepEqual(defTh.longNodeThresholds, DEFAULT_STAIRCASE_CONFIG.longNodeThresholds);
  assert.deepEqual(defTh.shortNodeThresholds, DEFAULT_STAIRCASE_CONFIG.shortNodeThresholds);
  const shiftedTh = buildNodeThresholdsFromStartPct(2);
  assert.deepEqual(shiftedTh.longNodeThresholds, [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08]);
  const sampleK25 = Array.from({ length: 12 }, () => ({ high: 102.5, low: 100 }));
  const sampleK45 = Array.from({ length: 12 }, () => ({ high: 104.5, low: 100 }));
  assert.equal(evaluate1hAmplitude(sampleK25, 12, null, { minPct: 2, maxPct: 4 }).activeStep.step, 2);
  assert.equal(evaluate1hAmplitude(sampleK25, 12, null, { minPct: 3, maxPct: 5 }).activeStep.step, 1);
  assert.equal(evaluate1hAmplitude(sampleK45, 12, null, { minPct: 2, maxPct: 4 }).activeStep.step, 3);
  const reversedRange = evaluate1hAmplitude(sampleK25, 12, null, { minPct: 4, maxPct: 2 });
  assert.equal(reversedRange.activeStep.step, 2, '上下限填反时应自动规范化不崩溃');
  console.log('✅ 测试 10 通过：7 节点顺序触发、急跌跳节点、防双倍负债、节点5/7还原、续跌全平重开、多空对称、模拟盘闭环及动态参数校验全部通过');

  // ------------------------------------------------------------------
  // 11. 12 根 1H K 线平均振幅 4 档动态参数测试
  // ------------------------------------------------------------------
  console.log('\n[测试 11] 12根1H平均振幅 (high-low)/open、4档边界匹配、B倍数/比例定制与模拟盘联动验证...');

  const mk12 = (amp: number) =>
    Array.from({ length: 12 }, () => ({ open: 100, high: 100 + amp * 100, low: 100 }));

  // 11A: 公式 (high - low) / open 仅取最近 12 根并忽略 open <= 0
  const mixedK = [
    { open: 100, high: 199, low: 100 }, // 第 1 根超出 12 根窗口应忽略
    ...Array.from({ length: 11 }, () => ({ open: 100, high: 102.4, low: 100 })),
    { open: 0, high: 120, low: 80 }, // open<=0 应忽略
  ];
  const calcMixed = calcAvg1HKlineAmplitude(mixedK, 12);
  assert.ok(Math.abs(calcMixed - 0.024) < 1e-6, `期望均幅 0.024，实际 ${calcMixed}`);

  // 11B: 4 档默认连续边界与步长/B触发阈值
  const tierCases: Array<{ amp: number; id: string; step: number; legB: number; nodes: number[] }> = [
    { amp: 0.0, id: 'TIER_1_LOW', step: 0.02, legB: 0.036, nodes: [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08] },
    { amp: 0.02, id: 'TIER_1_LOW', step: 0.02, legB: 0.036, nodes: [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08] },
    { amp: 0.021, id: 'TIER_2_MILD', step: 0.03, legB: 0.054, nodes: [-0.03, -0.054, -0.06, -0.084, -0.09, -0.114, -0.12] },
    { amp: 0.03, id: 'TIER_2_MILD', step: 0.03, legB: 0.054, nodes: [-0.03, -0.054, -0.06, -0.084, -0.09, -0.114, -0.12] },
    { amp: 0.031, id: 'TIER_3_HIGH', step: 0.04, legB: 0.072, nodes: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16] },
    { amp: 0.04, id: 'TIER_3_HIGH', step: 0.04, legB: 0.072, nodes: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16] },
    { amp: 0.045, id: 'TIER_4_EXTREME', step: 0.05, legB: 0.09, nodes: [-0.05, -0.09, -0.1, -0.14, -0.15, -0.19, -0.2] },
  ];
  for (const tc of tierCases) {
    const resolved = resolveVolatilityTier(tc.amp, DEFAULT_FOUR_TIER_VOLATILITY_CONFIG);
    assert.equal(resolved.tier.id, tc.id, `均幅 ${tc.amp} 应命中 ${tc.id}`);
    assert.ok(Math.abs(resolved.getCutAndHedgeLossThreshold(1) - tc.step) < 1e-9);
    assert.ok(Math.abs(resolved.getCutAndHedgeLossThreshold(2) - tc.step * 2) < 1e-9);
    assert.ok(Math.abs(resolved.legBTriggerLossRatio - tc.legB) < 1e-9);
    const mapped = buildSevenNodeParamsFromTier(resolved);
    assert.deepEqual(mapped.longNodeThresholds, tc.nodes);
    assert.deepEqual(mapped.shortNodeThresholds, tc.nodes.map((v) => -v));
  }

  // 11C: 自定义倍数与比例（cutRatio=0.2, hedgeOpenRatio=0.3, legBAddRatio=0.15, multiplier=1.5）
  const customFourTier = normalizeFourTierVolatilityConfig({
    ...DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
    tiers: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.tiers.map((t) =>
      t.id === 'TIER_1_LOW'
        ? { ...t, legBLossMultiplier: 1.5, cutRatio: 0.2, hedgeOpenRatio: 0.3, legBAddRatio: 0.15 }
        : t
    ),
  });
  const customResolved = resolveVolatilityTier(0.01, customFourTier);
  assert.ok(Math.abs(customResolved.legBTriggerLossRatio - 0.03) < 1e-9);
  const customMapped = buildSevenNodeParamsFromTier(customResolved);
  let customState = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const customCfg = {
    ...DEFAULT_STAIRCASE_CONFIG,
    ...customMapped,
  };
  customState = runStaircaseTick(customState, 98, customCfg).nextState; // 节点 1 (-2%)
  assert.equal(customState.currentNode, 1);
  assert.equal(customState.legA.amountU, 80); // 砍 20%
  assert.equal(customState.hedge.amountU, 30); // 对冲 30%
  customState = runStaircaseTick(customState, 97, customCfg).nextState; // 节点 2 (-3% = 2% * 1.5)
  assert.equal(customState.currentNode, 2);
  assert.equal(customState.legB.amountU, 15); // 原 B 15%

  // 11D: StaircaseSimBridge 端到端自动匹配第 2 档（2.5% 均幅 -> -3% 砍A/对冲，-5.4% 开B，-6% 再砍A/对冲）
  const bridgeTier2 = new StaircaseSimBridge({
    persistToStorage: false,
    getKlines1h: () => mk12(0.025),
  });
  const mkPos = (overrides: Partial<Position> & Pick<Position, 'symbol' | 'side' | 'amount' | 'entryPrice' | 'entryId'>): Position => ({
    markPrice: overrides.entryPrice,
    liquidationPrice: overrides.side === PositionSide.LONG ? overrides.entryPrice * 0.5 : overrides.entryPrice * 1.5,
    unrealizedPnL: 0,
    unrealizedPnLPercentage: 0,
    entryTime: 1000,
    ...overrides,
  });
  const simT2: Position[] = [mkPos({ symbol: 'AVAXUSDT', side: PositionSide.LONG, amount: 1, entryPrice: 100, markPrice: 100, cost_usdt: 100, entryId: 'AVAX_A' })];
  const tier2Actions = {
    openHedge: (main: Position, side: PositionSide, amtU: number, price: number) => {
      const existing = simT2.find((p) => p.side === side && Boolean(p.mainPositionId));
      if (existing) {
        existing.amount += amtU / price;
        existing.cost_usdt = (existing.cost_usdt || 0) + amtU;
      } else {
        simT2.push(mkPos({ symbol: main.symbol, side, amount: amtU / price, entryPrice: price, markPrice: price, cost_usdt: amtU, mainPositionId: main.entryId, entryId: 'AVAX_H' }));
      }
      return true;
    },
    closeHedge: () => true,
    closeMain: () => true,
    closePair: () => true,
    addMainLeg: () => null,
    reverseOpenMain: () => null,
    cutMainA: (main: Position, cutU: number, price: number) => {
      const qty = Math.min(main.amount, cutU / price);
      main.amount -= qty;
      main.cost_usdt = Math.max(0, (main.cost_usdt || 0) - cutU);
      return { filledQty: qty, avgPrice: price, filledAmountU: cutU };
    },
    openOrAddSubLedgerB: (symbol: string, side: PositionSide, addU: number, price: number) => {
      const existing = simT2.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX));
      if (existing) {
        existing.amount += addU / price;
        existing.cost_usdt = (existing.cost_usdt || 0) + addU;
      } else {
        simT2.push(mkPos({ symbol, side, amount: addU / price, entryPrice: price, markPrice: price, cost_usdt: addU, entryId: `${SEVEN_NODE_LEG_B_PREFIX}AVAX` }));
      }
      return { filledQty: addU / price, avgPrice: price, filledAmountU: addU };
    },
  };
  const rT2Init = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 100, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 1000, actions: tier2Actions });
  assert.equal(rT2Init?.state.resolvedVolatilityTier?.tier.id, 'TIER_2_MILD');
  assert.equal(rT2Init?.state.sevenNodeState?.currentNode, 0);
  // -2.5% 未达第 2 档步长 3%，应保持节点 0
  const rT2Hold = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 97.5, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 2000, actions: tier2Actions });
  assert.equal(rT2Hold?.state.sevenNodeState?.currentNode, 0);
  // -3.0% 触发节点 1
  const rT2N1 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 97, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 3000, actions: tier2Actions });
  assert.equal(rT2N1?.state.sevenNodeState?.currentNode, 1);
  // -5.4% 触发节点 2（原 B 开仓 = 3% * 1.8 = 5.4%）
  const rT2N2 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 94.6, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 4000, actions: tier2Actions });
  assert.equal(rT2N2?.state.sevenNodeState?.currentNode, 2);
  // -6.0% 触发节点 3（第 2 次砍 A / 开对冲）
  const rT2N3 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 94, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 5000, actions: tier2Actions });
  assert.equal(rT2N3?.state.sevenNodeState?.currentNode, 3);
  console.log('✅ 测试 11 通过：4档波动率计算、连续边界匹配、自定义倍数/比例及模拟盘动态联动全部通过');

  // ------------------------------------------------------------------
  // 12. 授权修复 1~5 与实盘 7 节点异步闭环回归验证
  // ------------------------------------------------------------------
  console.log('\n[测试 12] 修复 1~5（清零旧负债/maxRounds拦截/非对称比例/兜底阈值对齐）与实盘 stepLiveSymbol 验证...');

  // 12A: buildNodeThresholdsFromStartPct(4) 精确对齐 4/7.2/8/11.2/12/15.2/16%
  const built4 = buildNodeThresholdsFromStartPct(4);
  assert.deepEqual(built4.longNodeThresholds, [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16]);
  assert.deepEqual(built4.shortNodeThresholds, [0.04, 0.072, 0.08, 0.112, 0.12, 0.152, 0.16]);

  // 12B: 自定义非对称比例仍可正常触发节点 5/7 回原 A 开仓价解套 & 节点 7 续跌全平重建
  const asymCfg = {
    ...DEFAULT_STAIRCASE_CONFIG,
    cutRatio: 0.2,
    hedgeOpenRatio: 0.3,
    legBAddRatio: 0.2,
  };
  let asym = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [96, 92.8, 92, 88.8, 88, 84.8, 84]) {
    asym = runStaircaseTick(asym, p, asymCfg).nextState;
  }
  assert.equal(asym.currentNode, 7);
  assert.ok(Math.abs(asym.legB.amountU - 80) < 1e-6);
  assert.ok(Math.abs(asym.hedge.amountU - 120) < 1e-6);
  const asymRestore = runStaircaseTick(asym, 100, asymCfg);
  assert.equal(asymRestore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(asymRestore.nextState.legA.realizedCutLossU, 0);
  assert.equal(asymRestore.nextState.legA.debtAmountU, 0);
  const asymPeak = runStaircaseTick(asym, 70, asymCfg);
  const asymClear = runStaircaseTick(asymPeak.nextState, 72.5, asymCfg);
  assert.equal(asymClear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');

  // 12C: stepLiveSymbol 交易所净持仓下保留独立原 A/B 子账本、失败不推进并退避、maxRounds=1 收尾为 ALL_DONE
  const liveBridge = new StaircaseSimBridge({
    persistToStorage: false,
    getKlines1h: () => mk12(0.035), // 命中第 3 档：4 / 7.2 / 8 / 11.2 / 12 / 15.2 / 16%
  });
  const liveCalls: Array<{ purpose: string; action: string; side: PositionSide; quantity?: number; amountUsdt?: number }> = [];
  let shouldFailOrder = false;
  const mockExec = async (req: {
    symbol: string;
    exchange: 'BINANCE' | 'OKX';
    side: PositionSide;
    action: 'OPEN' | 'CLOSE';
    quantity?: number;
    amountUsdt?: number;
    leverage: number;
    reason: string;
    purpose: string;
  }) => {
    liveCalls.push({ purpose: req.purpose, action: req.action, side: req.side, quantity: req.quantity, amountUsdt: req.amountUsdt });
    if (shouldFailOrder) {
      return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: 'MOCK_EXCHANGE_FAIL' };
    }
    const qty = req.quantity ?? ((req.amountUsdt || 0) / 100);
    return { success: true, filledQty: qty, avgPrice: 100, filledAmountU: req.amountUsdt ?? qty * 100, orderId: 'LIVE_1' };
  };

  let nettedPositions: Position[] = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 1, entryPrice: 100, markPrice: 100, cost_usdt: 100, entryId: 'BIN_L' }),
  ];

  // 初始化节点 0
  const l0 = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 100, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 1000, executeOrder: mockExec,
  });
  assert.equal(l0?.state.sevenNodeState?.currentNode, 0);

  // 节点 1（-4%，96）：砍 A 25U + 开空对冲 25U
  const l1 = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 96, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 2000, executeOrder: mockExec,
  });
  assert.equal(l1?.state.sevenNodeState?.currentNode, 1);
  assert.equal(l1?.state.sevenNodeState?.legA.amountU, 75);
  assert.equal(l1?.state.sevenNodeState?.hedge.amountU, 25);

  // 模拟交易所净持仓返回（含空单对冲），节点 2（92.8）下单失败应不推进
  nettedPositions = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 0.75, entryPrice: 100, markPrice: 92.8, cost_usdt: 75, entryId: 'BIN_L' }),
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.SHORT, amount: 0.2604, entryPrice: 96, markPrice: 92.8, cost_usdt: 25, entryId: 'BIN_S' }),
  ];
  shouldFailOrder = true;
  const l2Fail = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 3000, executeOrder: mockExec,
  });
  assert.equal(l2Fail?.state.sevenNodeState?.currentNode, 1, '下单失败严禁推进节点');
  shouldFailOrder = false;

  // 退避窗口内不重复下单；退避过后成功进入节点 2 并保持原 A / 原 B 独立
  const l2Backoff = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 4000, executeOrder: mockExec,
  });
  assert.equal(l2Backoff, null, '失败退避期内必须拦截重试');

  const l2Ok = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 10000, executeOrder: mockExec,
  });
  assert.equal(l2Ok?.state.sevenNodeState?.currentNode, 2);
  assert.equal(l2Ok?.state.sevenNodeState?.legA.amountU, 75);
  assert.equal(l2Ok?.state.sevenNodeState?.legB.amountU, 25);

  // 即使交易所净持仓把 A+B 合并显示为 100U@98.2，子账本 A(75) 与 B(25) 仍绝不能被污染合并！
  nettedPositions = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 1.019, entryPrice: 98.2, markPrice: 92.0, cost_usdt: 100, entryId: 'BIN_L' }),
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.SHORT, amount: 0.2604, entryPrice: 96, markPrice: 92.0, cost_usdt: 25, entryId: 'BIN_S' }),
  ];
  for (const p of [92, 88.8, 88, 84.8, 84]) {
    await liveBridge.stepLiveSymbol({
      symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: p, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
      fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 11000 + Math.round((100 - p) * 100), executeOrder: mockExec,
    });
  }
  const st7 = liveBridge.getSymbolState('DOGEUSDT');
  assert.equal(st7?.sevenNodeState?.currentNode, 7);
  assert.equal(st7?.sevenNodeState?.legA.amountU, 0);
  assert.equal(st7?.sevenNodeState?.legB.amountU, 100);
  assert.equal(st7?.sevenNodeState?.hedge.amountU, 100);

  // 验证节点 7 砍仓 A 只传了部分数量（未全平主侧），保护原 B 不被误平
  const cut7Call = [...liveCalls].reverse().find((c) => c.purpose === 'CUT_A');
  assert.ok(cut7Call?.quantity && cut7Call.quantity > 0 && cut7Call.quantity < 0.3, '节点7砍A必须按剩余A精确数量部分平仓');

  // 节点 7 续跌冲高回落：maxRounds=1 时应仅全平收尾变为 ALL_DONE，不再发 REOPEN_A！
  const reopenCountBefore = liveCalls.filter((c) => c.purpose === 'REOPEN_A').length;
  await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 70, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 20000, executeOrder: mockExec,
  });
  const doneRes = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 72.5, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 21000, executeOrder: mockExec,
  });
  assert.equal(doneRes?.state.stage, 'ALL_DONE');
  assert.equal(doneRes?.state.completedRounds, 1);
  assert.equal(liveCalls.filter((c) => c.purpose === 'REOPEN_A').length, reopenCountBefore, '已达maxRounds=1严禁继续REOPEN_A');

  console.log('✅ 测试 12 通过：修复1~5与实盘7节点异步闭环（子账本隔离/失败退避/精确减A/ALL_DONE拦截）全部通过');

  console.log('\n🎉 ALL_STAIRCASE_HEDGE_TESTS_PASSED');
}

runStaircaseHedgeVerification().catch((err) => {
  console.error('❌ StaircaseHedge 回归测试失败:', err);
  process.exit(1);
});
