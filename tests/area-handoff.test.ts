import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packSheet, openSheet } from '../src/sheet.js';
import { acceptDeliveries, type Envelope } from '../src/desk/intake.js';
import { assemblyPlan, type Board } from '../src/desk/assembly.js';
import { review } from '../src/archive/kit-receipt.js';
import { sendArea, receiveArea, analyzeArea, missingSupports } from '../src/archive/area-handoff.js';
import { dispatch } from '../src/main.js';
import { board, changed, logFor, materials } from './material.js';
import type { InspectionNote } from '../src/desk/reinspection.js';
import type { Tryout } from '../src/desk/trials.js';

// 只覆盖 C/21(18..24, 9..17) 与 B/11，不触及区域外的 A/2(18..33, 2..21)。
const region = { x: 18, y: 9, width: 6, height: 8 };

function notebook(operations: Tryout[]): InspectionNote[] {
  return operations.flatMap((row): InspectionNote[] => row.kind === 'review' ? [{
    id: 'check-' + row.index,
    piece: row.piece,
    layer: row.layer,
    lotFingerprint: row.fingerprint,
    inspector: 'staff',
    observation: 'accept',
    comment: '',
    checkedIndex: row.index,
  }] : []);
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest();
}

test('授权区域交接只含表面件及其完整支撑闭包，独立终端可确认展示', () => {
  const sources = materials();
  const operations = logFor(sources);
  const handoff = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: notebook(operations), region, station: 'north',
  });
  const decision = receiveArea(handoff);
  assert.equal(decision.decision, 'display');
  assert.equal(decision.station, 'north');
  // 区域内最上层只有 C/21；支撑闭包必须一路带到底层 A/1。
  assert.deepEqual(decision.surface.visible.map(row => [row.layer, row.id]),
    [['C', 21]]);
  assert.deepEqual(decision.supports.map(row => [row.layer, row.id, row.under, row.surface]), [
    ['A', 1, 0, false],
    ['B', 11, 1, false],
    ['C', 21, 11, true],
  ]);
  // 区域外的 A/2 不参与该区域，不得出现在交接件里。
  assert.equal(decision.audit.sheetPieceCount, 3);
  assert.deepEqual(decision.audit.extraneousPieces, []);
  assert.equal(decision.audit.payloadLayers.join(','), 'A,B,C');
  assert.equal(decision.audit.memberCount, 3);
});

test('交接件物理上不含区域外原件内容，无法还原其他小组部件', () => {
  const sources = materials();
  const operations = logFor(sources);
  const handoff = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: notebook(operations), region,
  });
  const outsideA2 = sources[0]!.raw;
  // 完整 A 层原件整段不应出现在区域交接件中。
  assert.equal(handoff.includes(outsideA2), false);
  const intake = acceptDeliveries(sources, board.edition);
  const plan = assemblyPlan(intake, board);
  const selection = analyzeArea(board, intake, plan, region);
  assert.deepEqual(selection.surface.map(row => row.id), [21]);
  assert.deepEqual(selection.included.map(row => row.layer + '/' + row.id),
    ['A/1', 'B/11', 'C/21']);
  // 区域外、且不支撑任何区域表面件的 A/2 不在需求闭包内。
  assert.equal(selection.demanded.some(row => row.layer === 'A' && row.id === 2), false);
});

test('表面照片一致但边界支撑失效时，独立复算落回待补件', () => {
  const sources = materials();
  // 把 B/11 移到与 A/1 不相交：表面区域仍由 C/21 覆盖，但底层支撑断开。
  const shifted = changed(sources[1]!, 25);
  const broken: Envelope[] = [sources[0]!, shifted, sources[2]!];
  const held = review(board, broken, 'tester', []);
  assert.equal(held.plan.approved, false);
  const missing = missingSupports(board, held.intake, held.plan, region);
  assert.ok(missing.some(row => row.layer === 'B' && row.id === 11));
  const handoff = sendArea({
    board, arrivals: broken, participant: 'tester',
    actions: [], notes: [], region, station: 'north',
  });
  const decision = receiveArea(handoff);
  assert.equal(decision.decision, 'pending-parts');
  assert.match(decision.reasons.join(','), /待补件|边界支撑/);
  assert.ok(decision.audit.missing.some(row => row.layer === 'B' && row.id === 11));
});

test('同坐标另一版原件，期望版号不符时结论必须落回待补件', () => {
  const editionFive = materials(5);
  const panelFive: Board = { ...board, edition: 5 };
  const operations = logFor(editionFive, panelFive);
  const handoff = sendArea({
    board: panelFive, arrivals: editionFive, participant: 'tester',
    actions: operations, notes: notebook(operations), region, station: 'north',
  });
  // 学生终端按第 4 版授权复核：同坐标但原件来自第 5 版。
  const mismatch = receiveArea(handoff, 4);
  assert.equal(mismatch.decision, 'pending-parts');
  assert.match(mismatch.reasons.join(','), /另一版号/);
  assert.equal(mismatch.expectedEdition, 4);
  assert.equal(mismatch.edition, 5);
  // 不指定期望版号时，结构本身仍可确认展示。
  assert.equal(receiveArea(handoff).decision, 'display');
});

test('结构成立但缺独立复检时只能看图，补齐复检后才可确认展示', () => {
  const sources = materials();
  const operations = logFor(sources);
  const viewOnly = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: [], region,
  });
  const seen = receiveArea(viewOnly);
  assert.equal(seen.decision, 'view-only');
  assert.match(seen.reasons.join(','), /独立复检/);
  const cleared = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: notebook(operations), region,
  });
  assert.equal(receiveArea(cleared).decision, 'display');
});

test('缺整层底件时以待补件交接，且不夹带其他层多余部件', () => {
  const sources = materials();
  const noMiddle: Envelope[] = [sources[0]!, sources[2]!];
  const handoff = sendArea({
    board, arrivals: noMiddle, participant: 'tester',
    actions: [], notes: [], region, station: 'north',
  });
  const decision = receiveArea(handoff);
  assert.equal(decision.decision, 'pending-parts');
  assert.deepEqual(decision.audit.payloadLayers, ['A']);
  assert.deepEqual(decision.audit.extraneousPieces, []);
  // B 层缺件直接登记，C/21 因失去 B/11 支撑同样落入待补件。
  const missingKeys = decision.audit.missing.map(row => row.layer + '/' + row.id);
  assert.ok(missingKeys.includes('B/11'));
  assert.ok(missingKeys.includes('C/21'));
});

test('接收端审计能发现夹带的无关部件', () => {
  const sources = materials();
  const operations = logFor(sources);
  const handoff = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: notebook(operations), region,
  });
  // 篡改：在 A 层修剪原件里塞入区域外的 A/2，并重算各层摘要以绕过格式校验。
  const tampered = injectExtraneous(handoff);
  const decision = receiveArea(tampered);
  assert.deepEqual(decision.audit.extraneousPieces, [{ layer: 'A', id: 99 }]);
  assert.match(decision.reasons.join(','), /夹带/);
  assert.notEqual(decision.decision, 'display');
});

test('篡改交接件字节无法通过外层或内层摘要校验', () => {
  const sources = materials();
  const operations = logFor(sources);
  const handoff = sendArea({
    board, arrivals: sources, participant: 'tester',
    actions: operations, notes: notebook(operations), region,
  });
  const moved = Buffer.from(handoff);
  moved[moved.length - 40]! ^= 1;
  assert.throws(() => receiveArea(moved), /摘要不符/);
  assert.throws(() => receiveArea(handoff.subarray(0, -1)), /摘要不符/);
});

test('正式入口在无完整套件的终端独立办理区域交接', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'area-test-'));
  try {
    const paths = materials().map(x => ({ ...x, file: join(dir, x.serial + '.skt') }));
    await Promise.all(paths.map(x => writeFile(x.file, x.raw)));
    const boardPath = join(dir, 'board');
    const arrivalsPath = join(dir, 'arrivals');
    const actionsPath = join(dir, 'actions');
    const notesPath = join(dir, 'notes');
    const regionPath = join(dir, 'region');
    const outPath = join(dir, 'handoff');
    await writeFile(boardPath, JSON.stringify(board));
    await writeFile(arrivalsPath, JSON.stringify(paths.map(({ raw: _raw, ...x }) => x)));
    await writeFile(actionsPath, JSON.stringify(logFor(materials())));
    await writeFile(notesPath, JSON.stringify(notebook(logFor(materials()))));
    await writeFile(regionPath, JSON.stringify({ ...region, station: 'north' }));
    await dispatch('send-area', [boardPath, arrivalsPath, 'tester',
      actionsPath, notesPath, regionPath, outPath]);
    // 删除全部原始层文件，模拟学生终端没有完整套件。
    await Promise.all(paths.map(x => rm(x.file)));
    const report = await dispatch('receive-area', [outPath]) as Awaited<ReturnType<typeof receiveArea>>;
    assert.equal(report.decision, 'display');
    assert.equal(report.station, 'north');
    assert.deepEqual(report.audit.extraneousPieces, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('两组表面一致、底件不同的展台分别给出不同复检决定', () => {
  const goodSources = materials();
  const goodOps = logFor(goodSources);
  const good = sendArea({
    board, arrivals: goodSources, participant: 'tester',
    actions: goodOps, notes: notebook(goodOps), region, station: 'good',
  });

  // 同坐标、同表面覆盖，但 B 层来自另一版（几何一致、底件指纹不同）。
  const otherEdition = materials(9);
  const panelNine: Board = { ...board, edition: 9 };
  const otherOps = logFor(otherEdition, panelNine);
  const other = sendArea({
    board: panelNine, arrivals: otherEdition, participant: 'tester',
    actions: otherOps, notes: notebook(otherOps), region, station: 'other',
  });

  const goodDecision = receiveArea(good, 4);
  const otherDecision = receiveArea(other, 4);
  assert.equal(goodDecision.decision, 'display');
  assert.equal(otherDecision.decision, 'pending-parts');
  // 两者表面照片（可见层与件号）一致。
  assert.deepEqual(goodDecision.surface.visible.map(x => x.id),
    otherDecision.surface.visible.map(x => x.id));
  // 但底层来件指纹不同。
  const goodSupport = goodDecision.supports.find(x => x.layer === 'B')!;
  const otherSupport = otherDecision.supports.find(x => x.layer === 'B')!;
  assert.notEqual(goodSupport.origin, otherSupport.origin);
});

/** 在 A 层修剪原件中注入区域外部件 A/2，并重算摘要使外层格式仍然自洽。 */
function injectExtraneous(handoff: Buffer): Buffer {
  // 找到第一个层载荷（KAH1 头之后），解析并替换 A 层修剪原件。
  const body = handoff.subarray(0, -32);
  const headerLength = body.readUInt32LE(4);
  const payloadCount = body.readUInt32LE(8);
  const headerEnd = 4 + 8 + headerLength;
  const headerBytes = body.subarray(12, headerEnd);
  let offset = headerEnd;
  const pieces: Buffer[] = [Buffer.from('KAH1'), body.subarray(4, 12), headerBytes];
  for (let i = 0; i < payloadCount; i++) {
    const headStart = offset;
    const nameWidth = body[offset]!;
    const layer = body.subarray(offset + 1, offset + 1 + nameWidth).toString('ascii');
    const sheetBytes = body.readUInt32LE(offset + 1 + nameWidth);
    const memberCount = body.readUInt32LE(offset + 5 + nameWidth);
    // 载荷头含两个 32 字节摘要：修剪原件摘要 + 交接说明摘要。
    const sheetStart = offset + 9 + nameWidth + 64;
    const sheet = openSheet(body.subarray(sheetStart, sheetStart + sheetBytes));
    let trimmed: Buffer;
    if (layer === 'A') {
      // 注入一个不在授权区域、也不在支撑闭包内的全新部件。
      sheet.pieces.push({ id: 99, x: 40, y: 30, width: 4, height: 4, under: 0 });
      trimmed = packSheet(sheet);
    } else {
      trimmed = Buffer.from(body.subarray(sheetStart, sheetStart + sheetBytes));
    }
    const name = Buffer.from(layer, 'ascii');
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32LE(trimmed.length, 0);
    sizes.writeUInt32LE(memberCount, 4);
    pieces.push(Buffer.from([name.length]), name, sizes, digest(trimmed), digest(headerBytes), trimmed);
    offset = sheetStart + sheetBytes;
    void headStart;
  }
  const rebuilt = Buffer.concat(pieces);
  return Buffer.concat([rebuilt, digest(rebuilt)]);
}
