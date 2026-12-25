// SYNTHETIC UI-PREVIEW FIXTURE — NOT A REAL CHIP RUN.
//
// This file exists only so the redesigned EDA workbench can be rendered and
// screenshotted from a plain HTML page without the official DSH host, a model
// request, WSL or any EDA tool. Every number, path, log line and record below is
// invented for layout QA. It must never be quoted as a real run result, acceptance
// verdict or benchmark: the fixture is marked `fixture: true`, the preview page
// shows a synthetic-data watermark in the layout image, and the mock bridge below
// never touches the network or the filesystem.
//
// Consumed by desktop/scripts/preview-workbench.mjs, which esbuild-bundles this
// entry (CSS imported as text) into desktop/.runtime/preview-workbench/preview.js
// and captures it with Electron. Keep the entry self-contained and deterministic:
// no real timers/randomness, fixed timestamps and a frozen Date.now().
//
// URL parameters supported by the initial load:
//   ?tab=<overview|issues|flow|ppa|spec|delivery|history|settings>
//   ?theme=<light|dark>
//   ?width=<px>            (informational; the capture script sizes the window)
//
// The capture script switches tabs/themes through window.__PREVIEW__.apply().
import React from 'react';
import {createRoot} from 'react-dom/client';
import {EdaWorkbenchPage} from '../../dsh-shell/eda-client/src/workbench.jsx';
import {createConversationExecutionFeed} from '../../dsh-shell/eda-client/src/execution-conversation.jsx';
import surfaceCss from '../../dsh-shell/eda-client/src/surface-layout.css';
import executionCss from '../../dsh-shell/eda-client/src/execution.css';
// theme.css owns the --eda-* design tokens; client.css/workbench.css own surfaces.
// All three are always imported so the preview keeps working while the Lead edits
// the plugin's CSS split.
import themeCss from '../../dsh-shell/eda-client/src/theme.css';
import clientCss from '../../dsh-shell/eda-client/src/client.css';
import workbenchCss from '../../dsh-shell/eda-client/src/workbench.css';
import readabilityCss from '../../dsh-shell/eda-client/src/readability.css';

/* ------------------------------------------------------------------------- */
/* Synthetic fixture constants (never real paths, metrics or verdicts)        */
/* ------------------------------------------------------------------------- */

const FIXTURE_NOW = Date.parse('2026-10-20T10:00:00.000Z');
const WORKSPACE = 'D:/ChipGO-preview';
const PROJECT_DIR = `${WORKSPACE}/projects/dut`;
const SESSION_ID = 'session-preview-mac';
const RUN_FAILED = 'run-20261020-031';
const RUN_PASSED = 'run-20261020-030';
const RUN_RUNNING = 'run-20261020-032';
const FAILED_EVIDENCE = `desktop/eda/.runtime/runs/${RUN_FAILED}`;
const PASSED_EVIDENCE = `desktop/eda/.runtime/runs/${RUN_PASSED}`;
const RUNNING_EVIDENCE = `desktop/eda/.runtime/runs/${RUN_RUNNING}`;
const SPEC_PATH = `${PROJECT_DIR}/eda-spec.json`;
const SPEC_SHA256 = '3f6a91c85d02e4b7a8f1c2d3e4b5a6978879a0b1c2d3e4f5061728394a5b6c7d';

/** Shape validated by desktop/dsh-shell/project-files.cjs (schema 1, kind + target keys). */
const SYNTHETIC_SPEC = {
  schema: 1,
  kind: 'agentic-eda-design-spec',
  name: 'dut',
  top: 'dut',
  clock: 'clk',
  periodNs: 5,
  reset: 'rst_n',
  pdk: 'Nangate45',
  sources: ['rtl/dut.v', 'rtl/mac_accumulator.v'],
  testbench: 'tb/tb_dut.v',
  targets: {maxAreaUm2: 20000, maxPowerMw: 10, clockPeriodNs: 5},
  functionalSpec:
    '合成预览规格：支持 ready/valid 反压的双通道定点 MAC 数据通路，保持满吞吐、输入输出顺序与定点精度。本段文字仅用于界面排版检查，不代表真实设计。',
  interfaceSpec:
    '合成预览接口：clk、rst_n；输入 operand_a[15:0]、operand_b[15:0]、ready；输出 result[31:0]、valid。',
  acceptanceNotes: '合成预览：验收以维护者固定测试台为准；本文件不会写入磁盘。',
  notes: 'EDA 工作台视觉预览的合成数据。',
  createdAt: '2026-10-20T07:40:00.000Z',
  updatedAt: '2026-10-20T09:02:00.000Z',
};

/** Mutable in-page spec state so `readSpec` after a mocked `writeSpec` agrees. */
const specState = {spec: {...SYNTHETIC_SPEC}, savedAt: '2026-10-20T09:02:00.000Z', sha256: SPEC_SHA256};

const DESIGN_INPUTS = [
  {name: 'dut.v', relPath: 'rtl/dut.v', kind: 'rtl', bytes: 6144},
  {name: 'mac_accumulator.v', relPath: 'rtl/mac_accumulator.v', kind: 'rtl', bytes: 4096},
  {name: 'tb_dut.v', relPath: 'tb/tb_dut.v', kind: 'testbench', bytes: 3072},
  {name: 'dut.sdc', relPath: 'constraints/dut.sdc', kind: 'constraint', bytes: 1024},
  {name: 'config.json', relPath: 'config/config.json', kind: 'config', bytes: 512},
  {name: 'filelist.f', relPath: 'rtl/filelist.f', kind: 'other', bytes: 256},
];

/** Attempt rows follow the host projection contract consumed by format.mjs. */
const FAILED_ATTEMPTS = [
  {
    n: 1,
    state: 'failed',
    verdictPassed: false,
    seconds: 2910,
    updatedAt: '2026-10-20T09:12:00.000Z',
    metrics: {area: 19204, setup: -0.241, hold: 0.018, violations: 13},
    physicalDetails: {routeDrc: 9, antenna: 4},
    power: {totalW: 0.0091},
    violations: 13,
  },
  {
    n: 2,
    state: 'failed',
    verdictPassed: false,
    seconds: 2760,
    updatedAt: '2026-10-20T09:28:00.000Z',
    metrics: {area: 18540, setup: -0.193, hold: 0.031, violations: 9},
    physicalDetails: {routeDrc: 7, antenna: 2},
    power: {totalW: 0.0087},
    violations: 9,
  },
  {
    n: 3,
    state: 'failed',
    verdictPassed: false,
    seconds: 2840,
    updatedAt: '2026-10-20T09:40:00.000Z',
    metrics: {area: 18432, setup: -0.182, hold: 0.045, violations: 7},
    physicalDetails: {routeDrc: 5, antenna: 2},
    power: {totalW: 0.0084},
    violations: 7,
  },
];

const RUNS = [
  {
    id: RUN_RUNNING,
    sessionId: SESSION_ID,
    title: 'MAC 反压路径 PPA 优化（合成预览）',
    state: 'running',
    currentStage: 'route',
    attempts: 1,
    attemptRows: [
      {
        n: 1,
        state: 'running',
        verdictPassed: null,
        seconds: null,
        updatedAt: '2026-10-20T09:52:00.000Z',
        metrics: {area: 19010},
        physicalDetails: {},
        power: null,
        violations: null,
      },
    ],
    verdictPassed: false,
    metrics: {area: 19010},
    physicalDetails: {},
    power: null,
    summary: null,
    evidenceDir: `${RUNNING_EVIDENCE}/attempt-01`,
    gdsPath: null,
    layoutPath: null,
    artifacts: {},
    reportFiles: [{name: 'route.log', relPath: 'route/route.log'}],
    updatedAt: '2026-10-20T09:52:00.000Z',
    tag: '合成预览',
    source: 'fixture',
    live: true,
    fixture: true,
  },
  {
    id: RUN_FAILED,
    sessionId: SESSION_ID,
    title: '带反压的 MAC 数据通路（合成预览）',
    state: 'failed',
    currentStage: 'signoff',
    attempts: 3,
    attemptRows: FAILED_ATTEMPTS,
    verdictPassed: false,
    metrics: {area: 18432, setup: -0.182, hold: 0.045, violations: 7},
    physicalDetails: {routeDrc: 5, antenna: 2},
    power: {
      totalW: 0.0084,
      corner: 'tt_25C',
      corners: [
        {corner: 'ff_-40C', totalW: 0.0112},
        {corner: 'tt_25C', totalW: 0.0084},
        {corner: 'ss_125C', totalW: 0.0069},
      ],
    },
    summary: {functionalPass: true, timingPass: false, physicalPass: false, rtl2gdsComplete: false, seconds: 2840},
    evidenceDir: `${FAILED_EVIDENCE}/attempt-03`,
    gdsPath: null,
    layoutPath: null,
    artifacts: {
      def: {path: 'route/dut.def', bytes: 1843200},
      lef: {path: 'route/dut.lef', bytes: 245760},
      odb: {path: 'route/dut.odb', bytes: 4194304},
    },
    reportFiles: [
      {name: 'route.drc.rpt', relPath: 'attempt-03/route/route.drc.rpt', kind: 'route_drc', bytes: 14336},
      {name: 'antenna.rpt', relPath: 'attempt-03/signoff/antenna.rpt', kind: 'antenna', bytes: 6144},
      {name: 'timing.rpt', relPath: 'attempt-03/signoff/timing.rpt', kind: 'timing', bytes: 28672},
      {name: 'lvs.rpt', relPath: 'attempt-03/signoff/lvs.rpt', kind: 'lvs', bytes: 9216},
    ],
    updatedAt: '2026-10-20T09:40:00.000Z',
    tag: '合成预览',
    source: 'fixture',
    live: false,
    fixture: true,
  },
  {
    id: RUN_PASSED,
    sessionId: SESSION_ID,
    title: 'MAC 数据通路基线（合成预览）',
    state: 'completed',
    currentStage: 'verify',
    attempts: 1,
    attemptRows: [
      {
        n: 1,
        state: 'passed',
        verdictPassed: true,
        seconds: 2650,
        updatedAt: '2026-10-20T08:20:00.000Z',
        metrics: {area: 17820, setup: 0.061, hold: 0.012, violations: 0},
        physicalDetails: {routeDrc: 0, magicDrc: 0, lvs: 0, antenna: 0, xor: 0},
        power: {totalW: 0.0079},
        violations: 0,
      },
    ],
    verdictPassed: true,
    metrics: {area: 17820, setup: 0.061, hold: 0.012, violations: 0},
    physicalDetails: {routeDrc: 0, magicDrc: 0, lvs: 0, antenna: 0, xor: 0},
    power: {totalW: 0.0079, corner: 'tt_25C'},
    summary: {functionalPass: true, timingPass: true, physicalPass: true, rtl2gdsComplete: true, seconds: 2650},
    evidenceDir: `${PASSED_EVIDENCE}/attempt-01`,
    gdsPath: 'gds/dut.gds',
    layoutPath: 'gds/layout.png',
    artifacts: {
      gds: {path: 'gds/dut.gds', bytes: 8388608},
      def: {path: 'route/dut.def', bytes: 1843200},
      lef: {path: 'route/dut.lef', bytes: 245760},
      nl: {path: 'synthesis/dut.nl.v', bytes: 524288},
      odb: {path: 'route/dut.odb', bytes: 4194304},
      sdc: {path: 'signoff/dut.sdc', bytes: 2048},
    },
    reportFiles: [
      {name: 'route.drc.rpt', relPath: 'attempt-01/route/route.drc.rpt', kind: 'route_drc', bytes: 12288},
      {name: 'timing.rpt', relPath: 'attempt-01/signoff/timing.rpt', kind: 'timing', bytes: 24576},
      {name: 'verdict.json', relPath: 'attempt-01/signoff/verdict.json', kind: 'manifest', bytes: 2048},
    ],
    updatedAt: '2026-10-20T08:20:00.000Z',
    tag: '合成预览',
    source: 'fixture',
    live: false,
    fixture: true,
  },
];

const SESSION = {
  id: SESSION_ID,
  cwd: PROJECT_DIR,
  title: 'MAC 数据通路（合成预览）',
  taskVersion: 2,
  fixture: true,
};

const RUNS_PROJECTION = {
  status: 'ok',
  indexPath: `${WORKSPACE}/desktop/eda/.runtime/desktop-index.json`,
  runsDir: `${WORKSPACE}/desktop/eda/.runtime/runs`,
  indexed: 3,
  total: 3,
  rows: RUNS,
  readModel: {available: true, updatedAt: '2026-10-20T09:52:00.000Z', totals: {runs: 3}},
  sessions: [SESSION],
};

const TASK = {
  status: 'ok',
  task: {
    version: 2,
    requirementsStatus: 'confirmed',
    requirements: {
      top: 'dut',
      clock: 'clk',
      period: 5,
      acceptance: {source: 'maintainer', test: 'tb_dut', notes: '合成预览：固定维护者测试台。'},
      definition: {
        functionalSpec:
          '合成预览：支持 ready/valid 反压的双通道定点 MAC 数据通路；保持满吞吐、输入输出顺序与定点精度。所有指标均为排版用示例值。',
        interfaceSpec: '合成预览接口：clk / rst_n / operand_a[15:0] / operand_b[15:0] / ready / result[31:0] / valid。',
        limits: {max_area: 20000, max_power_mw: 10},
      },
    },
    definition: {
      functionalSpec:
        '合成预览：支持 ready/valid 反压的双通道定点 MAC 数据通路；保持满吞吐、输入输出顺序与定点精度。所有指标均为排版用示例值。',
      interfaceSpec: '合成预览接口：clk / rst_n / operand_a[15:0] / operand_b[15:0] / ready / result[31:0] / valid。',
      limits: {max_area: 20000, max_power_mw: 10},
    },
    fixture: true,
  },
};

const MEMORY_RECORDS = [
  {
    kind: 'finding',
    taskVersion: 2,
    at: '2026-10-20T08:52:00.000Z',
    text: '合成预览记录：route.drc.rpt 的 5 处短路集中在累加器到输出寄存器的并行总线上；全部为示例数据。',
    evidence: ['route/route.drc.rpt'],
    run: RUN_FAILED,
    design: {top: 'dut'},
  },
  {
    kind: 'repair',
    taskVersion: 2,
    at: '2026-10-20T09:06:00.000Z',
    text: '合成预览记录：在累加器输出总线上插入两级缓冲并重新布局；Setup 从 -0.241 ns 变化到 -0.193 ns（示例值）。',
    evidence: ['signoff/timing.rpt', 'route/route.drc.rpt'],
    run: RUN_FAILED,
    design: 'dut · 合成预览',
  },
  {
    kind: 'repair',
    taskVersion: 2,
    at: '2026-10-20T09:24:00.000Z',
    text: '合成预览记录：缩短 MAC 关键路径的布线层跳变，天线违例从 4 项降到 2 项（示例值）。',
    evidence: ['signoff/antenna.rpt'],
    run: RUN_FAILED,
  },
  {
    kind: 'failed-repair',
    taskVersion: 2,
    at: '2026-10-20T09:31:00.000Z',
    text: '合成预览记录：尝试放宽 SDC 时钟不确定性被拒绝——验收条件不得放宽。',
    evidence: ['signoff/timing.rpt'],
    run: RUN_FAILED,
  },
  {
    kind: 'implementation',
    taskVersion: 2,
    at: '2026-10-20T09:38:00.000Z',
    text: '合成预览记录：当前实现哈希仅用于界面展示，不对应任何真实 RTL 修改。',
    evidence: [],
    run: RUN_FAILED,
  },
  {
    kind: 'review',
    taskVersion: 2,
    at: '2026-10-20T09:44:00.000Z',
    text: '合成预览记录：评审结论——先收敛 DRC 与天线，再在功能回归通过后评估 PPA。',
    evidence: ['verdict.json'],
    run: RUN_FAILED,
  },
  {
    kind: 'result',
    taskVersion: 2,
    at: '2026-10-20T09:46:00.000Z',
    text: '合成预览记录：本次运行未通过独立签核；所有数值为界面示例。',
    evidence: ['signoff/verdict.json'],
    run: RUN_FAILED,
  },
];

const EVIDENCE_ENTRIES = [
  {name: 'gds', kind: 'directory', size: null},
  {name: 'route', kind: 'directory', size: null},
  {name: 'signoff', kind: 'directory', size: null},
  {name: 'route.drc.rpt', kind: 'file', size: 14336},
  {name: 'antenna.rpt', kind: 'file', size: 6144},
  {name: 'timing.rpt', kind: 'file', size: 28672},
  {name: 'lvs.rpt', kind: 'file', size: 9216},
  {name: 'verdict.json', kind: 'file', size: 2048},
  {name: 'route.log', kind: 'file', size: 184320},
  {name: 'metrics.json', kind: 'file', size: 4096},
  {name: 'layout.png', kind: 'file', size: 65536},
  {name: 'flow-summary.md', kind: 'file', size: 8192},
];

const PREFLIGHT = {
  status: 'ok',
  data: {
    passed: false,
    at: '2026-10-20T08:40:00.000Z',
    distro: 'Ubuntu-22.04',
    checks: [
      {id: 'wsl', label: 'WSL 运行环境', status: 'pass', detail: 'Ubuntu-22.04（合成预览）'},
      {id: 'disk', label: '磁盘空间', status: 'pass', detail: '剩余 42 GiB（示例值）'},
      {id: 'pdk', label: '工艺库', status: 'pass', detail: 'Nangate45（合成预览）'},
      {id: 'klayout', label: 'KLayout 版图预览', status: 'warn', detail: '版本未固定，预览图可能不一致（示例）'},
      {id: 'orfs', label: 'ORFS 配置', status: 'pass', detail: '配置可读（合成预览）'},
      {id: 'license', label: '工具许可', status: 'skip', detail: '开源工具，无需许可（示例）'},
    ],
  },
};

const LOG_TAIL = [
  '[fixture] synthetic preview log — not a real EDA execution',
  '[route] detailed routing started for dut (synthetic)',
  '[route] iter 1: violations 13 (routeDrc 9, antenna 4)',
  '[route] iter 2: violations 9 (routeDrc 7, antenna 2)',
  '[route] iter 3: violations 7 (routeDrc 5, antenna 2) — stopped',
  '[signoff] DRC 5 shorts, antenna 2, LVS clean (synthetic)',
  '[verify] verdict: physicalPass=false, timingPass=false (synthetic)',
  '[evidence] written to desktop/eda/.runtime/runs/run-20261020-031/attempt-03',
].join('\n');

/* ------------------------------------------------------------------------- */
/* Synthetic floorplan PNG (canvas, fixture-only watermark)                  */
/* ------------------------------------------------------------------------- */

/**
 * Draw a deterministic synthetic "floorplan" thumbnail. This is NOT a KLayout
 * render and NOT a real GDS: it is a stable placeholder for layout-preview QA.
 * @returns {Uint8Array} PNG bytes
 */
function syntheticLayoutPng() {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 460;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#101418';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // Deterministic pseudo-random source so every capture run is identical.
  let seed = 20261020;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const layers = ['#2f6fed', '#3f8f5b', '#b9793a', '#8a5cc7', '#4c8f9a'];
  // Die outline.
  ctx.strokeStyle = '#7c8794';
  ctx.lineWidth = 2;
  ctx.strokeRect(28, 24, canvas.width - 56, canvas.height - 88);
  // Placed standard-cell rows inside the die.
  for (let row = 0; row < 12; row += 1) {
    const y = 44 + row * 28;
    ctx.fillStyle = row % 2 === 0 ? '#1b2330' : '#182028';
    ctx.fillRect(44, y, canvas.width - 88, 18);
    let x = 52;
    while (x < canvas.width - 60) {
      const width = 12 + Math.round(rand() * 46);
      if (rand() > 0.28) {
        ctx.fillStyle = layers[Math.floor(rand() * layers.length)];
        ctx.globalAlpha = 0.55 + rand() * 0.4;
        ctx.fillRect(x, y + 2, width, 14);
        ctx.globalAlpha = 1;
      }
      x += width + 6;
    }
  }
  // A few macro blocks.
  const macros = [
    [96, 96, 120, 70],
    [430, 196, 150, 84],
    [520, 70, 110, 96],
  ];
  for (const [x, y, width, height] of macros) {
    ctx.strokeStyle = '#9aa7b5';
    ctx.strokeRect(x, y, width, height);
    ctx.fillStyle = '#1d2735';
    ctx.fillRect(x + 3, y + 3, width - 6, height - 6);
  }
  // Pin ring.
  ctx.fillStyle = '#56616e';
  for (let index = 0; index < 26; index += 1) ctx.fillRect(28 + index * 25, 14, 12, 6);
  for (let index = 0; index < 18; index += 1) ctx.fillRect(28 + index * 37, 432, 12, 6);
  // Fixture watermark: the image is never presented as real silicon data.
  ctx.fillStyle = 'rgba(240, 244, 248, 0.78)';
  ctx.font = '600 14px "Segoe UI", "Microsoft YaHei", sans-serif';
  ctx.fillText('SYNTHETIC PREVIEW · 非真实版图 / NOT A REAL GDS', 44, 34);
  ctx.fillStyle = 'rgba(160, 170, 182, 0.9)';
  ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
  ctx.fillText('fixture layout.png · canvas placeholder for UI QA', 44, 414);
  const dataUrl = canvas.toDataURL('image/png');
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/* ------------------------------------------------------------------------- */
/* Mock native bridge (all async, deterministic, no filesystem/network)      */
/* ------------------------------------------------------------------------- */

const BOOTSTRAP = {
  mode: 'dsh',
  version: '0.13.0-preview',
  workspace: WORKSPACE,
  hostMode: 'official-web',
  provider: 'deepseek',
  model: 'deepseek-v4-preview',
  autoLanding: true,
  hostLog: `${WORKSPACE}/.runtime/dsh-host.log`,
  shellLog: `${WORKSPACE}/.runtime/dsh-shell.log`,
  fixture: true,
};

function installMockBridge() {
  window.__EDA_DESKTOP__ = {
    protocolVersion: 1,
    fixture: true,
    getBootstrap: async () => ({...BOOTSTRAP}),
    getSettings: async () => ({
      ok: true,
      settings: {distro: 'Ubuntu-22.04', workspace: WORKSPACE, providerMode: 'deepseek', model: 'deepseek-v4-preview'},
    }),
    saveSettings: async incoming => ({
      ok: true,
      errors: {},
      settings: {
        distro: incoming?.distro || 'Ubuntu-22.04',
        workspace: incoming?.workspace || WORKSPACE,
        providerMode: 'deepseek',
        model: 'deepseek-v4-preview',
      },
    }),
    pickDirectory: async () => ({paths: [PROJECT_DIR], cancelled: false}),
    pickFiles: async () => ({
      paths: [`${PROJECT_DIR}/rtl/dut.v`, `${PROJECT_DIR}/constraints/dut.sdc`],
      cancelled: false,
    }),
    openPath: async () => ({ok: true}),
    revealPath: async () => ({ok: true}),
    restartHost: async () => ({ok: true, restarting: true}),
    renderLayout: async () => ({ok: true, path: `${FAILED_EVIDENCE}/attempt-03/layout.png`, fixture: true}),
    readSpec: async cwd => ({
      ok: true,
      path: SPEC_PATH,
      spec: {...specState.spec},
      bytes: 2048,
      sha256: specState.sha256,
      mtime: specState.savedAt,
      fixture: true,
      cwd: typeof cwd === 'string' ? cwd : PROJECT_DIR,
    }),
    writeSpec: async (cwd, incoming) => {
      const merged = {...specState.spec, ...(incoming && typeof incoming === 'object' ? incoming : {})};
      merged.schema = 1;
      merged.kind = 'agentic-eda-design-spec';
      merged.createdAt = merged.createdAt || '2026-10-20T07:40:00.000Z';
      merged.updatedAt = '2026-10-20T10:00:00.000Z';
      specState.spec = merged;
      specState.savedAt = merged.updatedAt;
      specState.sha256 = 'c1d2e3f4a5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      return {
        ok: true,
        path: `${cwd || PROJECT_DIR}/eda-spec.json`,
        bytes: JSON.stringify(merged).length,
        sha256: specState.sha256,
        backupPath: null,
        fixture: true,
      };
    },
    listDesignInputs: async cwd => ({
      ok: true,
      cwd: typeof cwd === 'string' && cwd !== '' ? cwd : PROJECT_DIR,
      entries: DESIGN_INPUTS.map(entry => ({...entry})),
      fixture: true,
    }),
  };
}

/* ------------------------------------------------------------------------- */
/* Data loader: one synthetic harness state shared by every workbench page   */
/* ------------------------------------------------------------------------- */

let layoutBytes = null;

/** Synthetic report text for the report modal; fixture-only, never a real report. */
function syntheticReportText(relPath) {
  const name = String(relPath || '').split('/').pop() || 'report';
  return [
    `# SYNTHETIC PREVIEW REPORT — ${name} (fixture only, not a real EDA report)`,
    '',
    `path: ${FAILED_EVIDENCE}/attempt-03/${relPath}`,
    'generated-by: workbench-preview fixture (invented data)',
    '',
    'summary:',
    '  functional  : PASS (synthetic)',
    '  timing      : FAIL — worst setup -0.182 ns, worst hold +0.045 ns (synthetic)',
    '  physical    : FAIL — route DRC 5, antenna 2 (synthetic)',
    '  acceptance  : not passed (synthetic)',
    '',
    'detail:',
    '  This text exists only so the report modal can be screenshotted.',
    '  所有内容均为界面排版用的合成数据，不能作为真实芯片运行的证据。',
  ].join('\n');
}

function buildData() {
  if (layoutBytes === null) layoutBytes = syntheticLayoutPng();
  const counts = {};
  for (const record of MEMORY_RECORDS) counts[record.kind] = (counts[record.kind] || 0) + 1;
  return {
    fixture: true,
    bootstrap: {...BOOTSTRAP},
    workspace: WORKSPACE,
    sessionId: SESSION_ID,
    sessionCwd: PROJECT_DIR,
    sessions: [{...SESSION}],
    sessionRunCount: 3,
    selectedRunId: RUN_FAILED,
    runs: {...RUNS_PROJECTION, rows: RUNS.map(run => ({...run}))},
    task: {status: 'ok', task: {version: 2, requirementsStatus: 'confirmed', requirements: TASK.task.requirements, definition: TASK.task.definition}},
    state: {status: 'ok', data: {currentRunId: RUN_FAILED, remainingAttempts: 1, currentImplementationHash: '9f3c1b2e7a44d05c6b8a1f2e3d4c5b6a7980f1e2d3c4b5a6'}},
    memory: {status: 'ok', records: MEMORY_RECORDS.map(record => ({...record})), total: MEMORY_RECORDS.length, counts},
    evidence: {
      status: 'ok',
      runId: RUN_FAILED,
      dir: `${WORKSPACE}/${FAILED_EVIDENCE}/attempt-03`,
      entries: EVIDENCE_ENTRIES.map(entry => ({...entry})),
    },
    layout: {status: 'ok', path: `${FAILED_EVIDENCE}/attempt-03/layout.png`, bytes: layoutBytes},
    designInputs: {status: 'ok', cwd: PROJECT_DIR, entries: DESIGN_INPUTS.map(entry => ({...entry}))},
    spec: {status: 'ok', path: SPEC_PATH, spec: {...specState.spec}, bytes: 2048, sha256: specState.sha256, mtime: specState.savedAt},
    preflight: {status: 'ok', data: {passed: false, at: PREFLIGHT.data.at, distro: PREFLIGHT.data.distro, checks: PREFLIGHT.data.checks.map(check => ({...check}))}},
    logTail: {status: 'ok', path: `${FAILED_EVIDENCE}/attempt-03/route.log`, text: LOG_TAIL},
    readReportFile: async relPath => ({
      path: `${WORKSPACE}/${FAILED_EVIDENCE}/attempt-03/${relPath}`,
      text: syntheticReportText(relPath),
      truncated: false,
    }),
  };
}

/** Stable loader identity: WorkbenchPageBody re-runs its effect when this changes. */
const loadData = async () => buildData();
const prepareTask = async () => ({ok: true, fixture: true});
const openConversation = () => {};
/** Static surface navigation: the preview always shows the synthetic session. */
const previewNavigationSnapshot = {view: 'workbench', sessionId: SESSION_ID, title: 'dut'};
const navigation = {
  getSnapshot: () => previewNavigationSnapshot,
  subscribe: () => () => {},
  select: async () => previewNavigationSnapshot,
  openWorkbench: () => previewNavigationSnapshot,
};

/* ------------------------------------------------------------------------- */
/* Page setup: official theme switching, tab switching, readiness            */
/* ------------------------------------------------------------------------- */

const params = new URLSearchParams(window.location.search);
const config = {
  tab: params.get('tab') || null,
  theme: params.get('theme') === 'dark' ? 'dark' : 'light',
  width: Number.parseInt(params.get('width') || '', 10) || null,
};

// Determinism: the fixture is a static snapshot; freeze the wall clock so relative
// labels ("N 天前") do not drift between capture runs.
Date.now = () => FIXTURE_NOW;

function setTheme(theme) {
  if (theme === 'dark') document.body.dataset.dsDarkTheme = '1';
  else delete document.body.dataset.dsDarkTheme;
}

const pageErrors = [];
window.addEventListener('error', event => {
  pageErrors.push({kind: 'error', message: String(event?.message || event?.error || 'unknown error')});
});
window.addEventListener('unhandledrejection', event => {
  pageErrors.push({kind: 'unhandledrejection', message: String(event?.reason?.message || event?.reason || 'unknown rejection')});
});

function sameId(id) {
  const cleaned = String(id || '').replace(/^#/, '');
  return cleaned;
}

function tabButtons() {
  return [...document.querySelectorAll('[data-eda-tab], .eda-workbench-tabs [role="tab"], [role="tab"][id^="eda-tab-"]')];
}

function tabIds() {
  const ids = new Set();
  for (const button of tabButtons()) {
    const id = button.getAttribute('data-eda-tab') || (button.id || '').replace(/^eda-tab-/, '');
    if (id) ids.add(id);
  }
  return [...ids];
}

function selectedTab() {
  const button = tabButtons().find(item => item.getAttribute('aria-selected') === 'true');
  if (button) return button.getAttribute('data-eda-tab') || (button.id || '').replace(/^eda-tab-/, '');
  const ids = tabIds();
  const panel = [...document.querySelectorAll('[role="tabpanel"]')].find(item => !item.hasAttribute('hidden'));
  if (panel) {
    const id = (panel.id || '').replace(/^eda-page-/, '');
    if (ids.includes(id)) return id;
  }
  return null;
}

function workbenchStatus() {
  const root = document.querySelector('[data-eda-workbench]');
  return root ? root.getAttribute('data-eda-workbench-status') || 'unknown' : 'missing';
}

function resetScroll() {
  window.scrollTo(0, 0);
  const roots = document.querySelectorAll('[data-eda-workbench], .eda-workbench, .eda-wb-shell, [role="tabpanel"], .eda-pages, main');
  for (const element of roots) {
    try {
      if (element.scrollTop) element.scrollTop = 0;
      if (element.scrollLeft) element.scrollLeft = 0;
    } catch {}
  }
}

/**
 * Full-page capture mode (preview-only): let the workbench grow to its natural
 * height instead of scrolling inside a 100%-height container, so one PNG can show
 * an entire tab. Normal viewport mode restores the product layout untouched.
 */
function setFullPage(enabled) {
  const on = Boolean(enabled);
  document.documentElement.style.overflow = on ? 'visible' : 'hidden';
  document.body.style.overflow = on ? 'visible' : 'hidden';
  const workbench = document.querySelector('[data-eda-workbench]');
  if (workbench) {
    workbench.style.height = on ? 'auto' : '';
    workbench.style.overflow = on ? 'visible' : '';
  }
  resetScroll();
}

/** Content vs. viewport height, so the capture manifest can flag below-the-fold content. */
function measureContent() {
  const workbench = document.querySelector('[data-eda-workbench]');
  const rect = workbench ? workbench.getBoundingClientRect() : {width: 0, height: 0};
  return {
    viewport: {width: window.innerWidth, height: window.innerHeight},
    contentHeight: Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
      Math.ceil(rect.height),
      workbench ? workbench.scrollHeight : 0,
    ),
    contentWidth: Math.max(document.documentElement.scrollWidth, workbench ? workbench.scrollWidth : 0),
    workbenchScrollHeight: workbench ? workbench.scrollHeight : 0,
    workbenchClientHeight: workbench ? workbench.clientHeight : 0,
    horizontallyScrollable: workbench ? workbench.scrollWidth > workbench.clientWidth + 2 : false,
  };
}

/* ------------------------------------------------------------------------- */
/* Automated layout/contrast audit (QA aid; results go into manifest.json)   */
/* ------------------------------------------------------------------------- */

function parseColor(value) {
  const match = /^rgba?\(([^)]+)\)$/.exec(String(value || ''));
  if (!match) return null;
  const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return null;
  return {r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1};
}

function composite(fg, bg) {
  const alpha = Math.max(0, Math.min(1, fg.a));
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuma(color) {
  const channel = value => {
    const unit = value / 255;
    return unit <= 0.04045 ? unit / 12.92 : Math.pow((unit + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function contrastRatio(foreground, background) {
  const first = relativeLuma(foreground);
  const second = relativeLuma(background);
  const high = Math.max(first, second);
  const low = Math.min(first, second);
  return (high + 0.05) / (low + 0.05);
}

function effectiveBackground(element) {
  let node = element;
  while (node && node !== document.documentElement) {
    const parsed = parseColor(getComputedStyle(node).backgroundColor);
    if (parsed && parsed.a >= 0.95) return parsed;
    node = node.parentElement;
  }
  const bodyBackground = parseColor(getComputedStyle(document.body).backgroundColor);
  if (bodyBackground && bodyBackground.a >= 0.95) return bodyBackground;
  return document.body.dataset.dsDarkTheme === '1' ? {r: 21, g: 21, b: 23, a: 1} : {r: 255, g: 255, b: 255, a: 1};
}

function elementLabel(element) {
  const id = element.id ? `#${element.id}` : '';
  const classes = typeof element.className === 'string' ? element.className.split(/\s+/).filter(Boolean).slice(0, 3).map(name => `.${name}`).join('') : '';
  const hook = [...element.attributes].map(attribute => attribute.name).find(name => name.startsWith('data-eda-'));
  return `${element.tagName.toLowerCase()}${id}${classes}${hook ? `[${hook}]` : ''}`;
}

function rectInfo(element) {
  const rect = element.getBoundingClientRect();
  return {left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height)};
}

function overlaps(first, second) {
  const x = Math.max(0, Math.min(first.right, second.right) - Math.max(first.left, second.left));
  const y = Math.max(0, Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top));
  return x * y;
}

/** Heuristic QA audit: overflow, clipping, contrast, clipped images, header/nav collisions. */
function audit() {
  const result = {
    viewport: {width: window.innerWidth, height: window.innerHeight},
    overflow: [],
    clipped: [],
    lowContrast: [],
    brokenImages: [],
    headerOverlap: [],
    navOverflow: null,
    kpiClipping: [],
    counts: {},
  };
  const workbench = document.querySelector('[data-eda-workbench]');
  if (!workbench) { result.counts = {error: 'workbench missing'}; return result; }
  const visible = element => {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const viewportWidth = window.innerWidth;
  const scrollableAncestor = element => {
    let node = element.parentElement;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowX + style.overflowY)) return node;
      node = node.parentElement;
    }
    return null;
  };
  // 1) Elements poking outside the viewport horizontally (excluding intentional scrollers).
  for (const element of workbench.querySelectorAll('*')) {
    if (result.overflow.length >= 12) break;
    if (!visible(element)) continue;
    if (scrollableAncestor(element)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.right > viewportWidth + 2 || rect.left < -2) {
      result.overflow.push({element: elementLabel(element), rect: rectInfo(element), text: (element.textContent || '').trim().slice(0, 60)});
    }
  }
  // 2) Content clipped by fixed-height/overflow-hidden containers.
  for (const element of workbench.querySelectorAll('*')) {
    if (result.clipped.length >= 12) break;
    if (!visible(element)) continue;
    if (element === workbench) continue;
    const style = getComputedStyle(element);
    const clipX = /(hidden|clip)/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 2 && element.clientWidth > 0;
    const clipY = /(hidden|clip)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 2 && element.clientHeight > 0;
    if (!clipX && !clipY) continue;
    if (style.textOverflow === 'ellipsis' && clipX) continue; // intentional single-line ellipsis
    const text = (element.textContent || '').trim();
    if (text === '') continue;
    result.clipped.push({element: elementLabel(element), clipX, clipY, client: {width: element.clientWidth, height: element.clientHeight}, scroll: {width: element.scrollWidth, height: element.scrollHeight}, text: text.slice(0, 80)});
  }
  // 3) Text contrast against the effective background (approximate WCAG check).
  const contrastCandidates = [];
  for (const element of workbench.querySelectorAll('*')) {
    if (contrastCandidates.length >= 400) break;
    if (!visible(element)) continue;
    const ownText = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && (node.textContent || '').trim() !== '').map(node => node.textContent.trim()).join(' ');
    if (ownText === '') continue;
    const style = getComputedStyle(element);
    const size = Number.parseFloat(style.fontSize) || 13;
    if (size < 10) continue;
    const foreground = parseColor(style.color);
    if (!foreground) continue;
    const background = effectiveBackground(element);
    const composed = foreground.a < 0.95 ? composite(foreground, background) : foreground;
    const ratio = contrastRatio(composed, background);
    const weight = Number(style.fontWeight) || 400;
    const large = size >= 18.66 || (size >= 14 && weight >= 700);
    const threshold = large ? 3 : 4.5;
    if (ratio < threshold - 0.05) {
      contrastCandidates.push({element: elementLabel(element), ratio: Number(ratio.toFixed(2)), threshold, fontSize: size, weight, color: style.color, text: ownText.slice(0, 60)});
    }
  }
  result.lowContrast = contrastCandidates.sort((left, right) => left.ratio - right.ratio).slice(0, 15);
  // 4) Broken images (layout preview, icons with <img> are rare but must not be blank).
  for (const image of workbench.querySelectorAll('img')) {
    if (image.complete && image.naturalWidth === 0) {
      result.brokenImages.push({src: String(image.currentSrc || image.src).slice(0, 120), alt: image.alt});
    }
  }
  // 5) Header/context collisions: direct flex items must not overlap each other.
  for (const rowSelector of ['.eda-wb-header', '.eda-wb-chrome', '.eda-wb-header-actions']) {
    const row = workbench.querySelector(rowSelector);
    if (!row || !visible(row)) continue;
    const children = [...row.children].filter(child => visible(child));
    for (let first = 0; first < children.length; first += 1) {
      for (let second = first + 1; second < children.length; second += 1) {
        const area = overlaps(children[first].getBoundingClientRect(), children[second].getBoundingClientRect());
        if (area > 8) result.headerOverlap.push({row: rowSelector, first: elementLabel(children[first]), second: elementLabel(children[second]), overlapArea: Math.round(area)});
      }
    }
  }
  // 6) Tab navigation: does it need horizontal scrolling (cramped nav) or clip labels?
  const nav = workbench.querySelector('.eda-workbench-tabs');
  if (nav) {
    result.navOverflow = {
      scrollWidth: nav.scrollWidth,
      clientWidth: nav.clientWidth,
      requiresScroll: nav.scrollWidth > nav.clientWidth + 2,
      tabCount: nav.querySelectorAll('[data-eda-tab]').length,
      buttons: [...nav.querySelectorAll('[data-eda-tab]')].map(button => ({id: button.getAttribute('data-eda-tab'), width: Math.round(button.getBoundingClientRect().width)})),
    };
  }
  // 7) KPI tiles: value/label ellipsis truncation at narrow widths.
  for (const tile of workbench.querySelectorAll('[data-eda-kpi]')) {
    const value = tile.querySelector('.eda-kpi-value');
    if (value && value.scrollWidth > value.clientWidth + 2) {
      result.kpiClipping.push({kpi: tile.getAttribute('data-eda-kpi'), clientWidth: value.clientWidth, scrollWidth: value.scrollWidth, text: (value.textContent || '').trim().slice(0, 40)});
    }
  }
  result.counts = {
    overflow: result.overflow.length,
    clipped: result.clipped.length,
    lowContrast: result.lowContrast.length,
    brokenImages: result.brokenImages.length,
    headerOverlap: result.headerOverlap.length,
    kpiClipping: result.kpiClipping.length,
    navRequiresScroll: result.navOverflow ? result.navOverflow.requiresScroll : false,
  };
  return result;
}

async function nextFrame() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

async function settle() {
  await nextFrame();
  try {
    await document.fonts.ready;
  } catch {}
  const images = [...document.images].filter(image => !image.complete);
  if (images.length > 0) {
    await Promise.all(images.map(image => new Promise(resolve => {
      image.addEventListener('load', resolve, {once: true});
      image.addEventListener('error', resolve, {once: true});
      // A blob/decode failure must not hang the capture beyond this guard.
      setTimeout(resolve, 800);
    })));
  }
  await nextFrame();
  await new Promise(resolve => setTimeout(resolve, 40));
}

/** Wait until the workbench has left its loading state (bounded, never infinite). */
async function waitForReady() {
  // performance.now() keeps advancing even though Date.now() is frozen above.
  const deadline = performance.now() + 8000;
  for (;;) {
    const root = document.querySelector('[data-eda-workbench]');
    const status = workbenchStatus();
    if (root && (status === 'ready' || status === 'error')) break;
    if (performance.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  // Give the first data render one extra frame pair before declaring readiness.
  await settle();
}

installMockBridge();
setTheme(config.theme);

const style = document.createElement('style');
style.dataset.pluginCss = 'chipgo-workbench-preview';
style.textContent = [themeCss, clientCss, workbenchCss, surfaceCss, readabilityCss, executionCss].join('\n');
document.head.append(style);

// Preview-only page framing: the workbench owns its own scroll container, so the
// window/body must not scroll. Animations are disabled for deterministic captures.
const previewStyle = document.createElement('style');
previewStyle.textContent = `
  html, body { height: 100%; margin: 0; overflow: hidden; }
  #root { height: 100%; }
  *, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
  [data-eda-workbench] { height: 100%; }
`;
document.head.append(previewStyle);

const root = createRoot(document.getElementById('root'));
root.render(
  React.createElement(EdaWorkbenchPage, {
    t: typeof window.__EDA_PREVIEW_T__ === 'function' ? window.__EDA_PREVIEW_T__ : key => key,
    loadData,
    prepareTask,
    openConversation,
    navigation,
    executionFeed: createConversationExecutionFeed(navigation, () => ''),
    initialTab: config.tab || undefined,
  })
);

let readyPromise = null;

async function apply(next = {}) {
  if (next.theme === 'dark' || next.theme === 'light') setTheme(next.theme);
  if (readyPromise === null) readyPromise = waitForReady();
  await readyPromise;
  if (next.fullPage !== undefined) setFullPage(Boolean(next.fullPage));
  const requested = next.tab ? sameId(next.tab) : null;
  const available = tabIds();
  if (requested && requested !== selectedTab() && available.includes(requested)) {
    const button = tabButtons().find(item => (item.getAttribute('data-eda-tab') || (item.id || '').replace(/^eda-tab-/, '')) === requested);
    button?.click();
    await settle();
  }
  resetScroll();
  await settle();
  const measured = measureContent();
  return {
    requested,
    selected: selectedTab(),
    missing: Boolean(requested && !available.includes(requested)),
    available,
    theme: document.body.dataset.dsDarkTheme === '1' ? 'dark' : 'light',
    status: workbenchStatus(),
    title: document.title,
    fullPage: document.documentElement.style.overflow === 'visible',
    ...measured,
    errors: pageErrors.slice(),
  };
}

window.__PREVIEW__ = {
  config,
  fixture: true,
  description: 'Synthetic EDA workbench preview fixture (not a real chip run).',
  /** Read-only synthetic data snapshot for QA scripts (fixture-only, not a run). */
  data: () => buildData(),
  apply,
  setFullPage,
  measure: measureContent,
  audit,
  whenReady: async () => {
    if (readyPromise === null) readyPromise = waitForReady();
    await readyPromise;
    return {status: workbenchStatus(), tabs: tabIds(), selected: selectedTab(), theme: document.body.dataset.dsDarkTheme === '1' ? 'dark' : 'light'};
  },
  errors: () => pageErrors.slice(),
  tabs: () => tabIds(),
  selectedTab,
  status: workbenchStatus,
};
