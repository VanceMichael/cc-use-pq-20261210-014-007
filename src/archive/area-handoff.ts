import { createHash } from 'node:crypto';
import { openSheet, packSheet, type Piece, type Sheet } from '../sheet.js';
import { acceptDeliveries, LAYERS, type Envelope, type Intake, type Layer } from '../desk/intake.js';
import { assemblyPlan, overlaps, readBoard, readScopedBoard, type Assembly, type Board } from '../desk/assembly.js';
import { verifyTryout, type Tryout } from '../desk/trials.js';
import { resolveInspections, type InspectionNote } from '../desk/reinspection.js';
import { surveySurface } from '../desk/surface.js';

const MAGIC = Buffer.from('KAH1');
const HASH = 32;
const MAX_REGION_BYTES = 180 * 1024;
const MAX_HANDOFF = 1024 * 1024;
const MAX_TRIES = 1000;
const MAX_NOTES = 840;

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HandoffInput {
  board: Board;
  arrivals: Envelope[];
  participant: string;
  actions: Tryout[];
  notes: InspectionNote[];
  region: Region;
  station?: string;
}

interface SheetPayload {
  layer: Layer;
  edition: number;
  serial: string;
  sourceDigest: string;
  trimmed: Buffer;
  members: number[];
}

interface IncludedPiece {
  layer: Layer;
  id: number;
  under: number;
  origin: string;
}

function sha(data: Buffer) {
  return createHash('sha256').update(data).digest();
}

function validateStation(station: string | undefined) {
  if (station === undefined) {
    return undefined;
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(station)) {
    throw new RangeError('展台接收点无效');
  }
  return station;
}

export function validateRegion(region: Region): Region {
  const { x, y, width, height } = region;
  if (![x, y, width, height].every(Number.isInteger)
      || x < 0 || y < 0 || width < 1 || height < 1
      || x + width > 2048 || y + height > 2048) {
    throw new RangeError('授权区域不合法');
  }
  return { x, y, width, height };
}

function keyOf(layer: Layer, id: number) {
  return layer + '/' + id;
}

interface AreaAnalysis {
  /** 区域内实际可见的最上层表面件。 */
  surface: { layer: Layer; id: number; origin: string }[];
  /** 需求闭包中实际成立、可随件交接的成员。 */
  included: IncludedPiece[];
  /** 需求闭包中无法成立、必须落回待补件的部件。 */
  missing: { layer: Layer; id: number; reason: string }[];
  /** 需求闭包涉及的全部 (层, 件号)。 */
  demanded: { layer: Layer; id: number }[];
  isSurface: (layer: Layer, id: number) => boolean;
}

/**
 * 围绕授权区域计算需求闭包。表面件取区域内逐格可见的最上层件，被遮住且不承担
 * 支撑职责的下层作品不计入；再沿工作台清单与原件 under 链递归纳入全部真实支撑。
 * 成立的归入 included，无法成立的归入 missing，边界支撑失效或缺层都不会被表面掩盖。
 */
export function analyzeArea(board: Board, intake: Intake, plan: Assembly, region: Region): AreaAnalysis {
  const canonical = readBoard(board);
  validateRegion(region);

  // 原件几何表：先取已选中层文件，再用工作台清单补齐被拒/缺件的 under 关系。
  const geometry = new Map<string, Piece>();
  for (const layer of LAYERS) {
    for (const piece of intake.selected[layer]?.sheet.pieces ?? []) {
      geometry.set(keyOf(layer, piece.id), piece);
    }
  }
  const present = new Map(plan.placements.map(piece => [keyOf(piece.layer, piece.id), piece]));
  const supportOf = (layer: Layer, id: number): number => {
    const placed = present.get(keyOf(layer, id));
    if (placed) {
      return placed.under;
    }
    return geometry.get(keyOf(layer, id))?.under ?? 0;
  };

  // 区域内实际可见的最上层件，仅用于对外展示，不参与需求闭包（支撑失效时可见性
  // 会被下层顶替，不能据此判断区域本来要展出什么）。
  const sight = surveySurface(plan, region);
  const visibleKeys = new Set(sight.visible.map(row => keyOf(row.layer, row.id)));
  const window = { id: 0, under: 0, ...region };

  // 意图表面件：原件几何落在区域内、且该几何之上没有同区域更高层需求件覆盖。
  // 直接读原件几何而非拼装结果，因此支撑失效或缺件的最高层件仍能被识别。
  const shapes: { layer: Layer; id: number; piece: Piece }[] = [];
  for (const layer of LAYERS) {
    for (const id of canonical.required[layer]) {
      const piece = present.get(keyOf(layer, id)) ?? geometry.get(keyOf(layer, id));
      if (piece && overlaps(piece, window)) {
        shapes.push({ layer, id, piece });
      }
    }
  }
  const seedKeys = new Set<string>();
  for (const candidate of shapes) {
    const coveredAbove = shapes.some(other =>
      LAYERS.indexOf(other.layer) > LAYERS.indexOf(candidate.layer)
      && overlaps(other.piece, candidate.piece)
      && overlaps(other.piece, window));
    if (!coveredAbove) {
      seedKeys.add(keyOf(candidate.layer, candidate.id));
    }
  }

  // 沿工作台清单与原件 under 链递归闭包。under 优先读已成立件或原件几何；
  // 中间层整体缺失、读不到 under 时，回退到下层已成立件中几何位于该件区域内的
  // 边界底件，确保不会因省略关键支撑而缩小交接包。
  const demandedKeys = new Set<string>();
  const fallbackSupport = (layer: Layer, id: number): number => {
    const level = LAYERS.indexOf(layer);
    if (level === 0) {
      return 0;
    }
    const childLayer = LAYERS[level - 1]!;
    const shape = geometry.get(keyOf(layer, id));
    const candidates = plan.placements.filter(piece => piece.layer === childLayer
      && canonical.required[childLayer].includes(piece.id)
      && (!shape || overlaps(piece, shape)));
    candidates.sort((a, b) => a.id - b.id);
    return candidates[0]?.id ?? 0;
  };
  const demand = (layer: Layer, id: number) => {
    const key = keyOf(layer, id);
    if (demandedKeys.has(key)) {
      return;
    }
    demandedKeys.add(key);
    const level = LAYERS.indexOf(layer);
    if (level === 0) {
      return;
    }
    const childLayer = LAYERS[level - 1]!;
    const under = supportOf(layer, id) || fallbackSupport(layer, id);
    if (under) {
      demand(childLayer, under);
    }
  };
  for (const key of seedKeys) {
    const [layer, rawId] = key.split('/');
    demand(layer as Layer, Number(rawId));
  }

  const included: IncludedPiece[] = [];
  const missing: { layer: Layer; id: number; reason: string }[] = [];
  for (const layer of LAYERS) {
    for (const id of canonical.required[layer]) {
      if (!demandedKeys.has(keyOf(layer, id))) {
        continue;
      }
      const placed = present.get(keyOf(layer, id));
      if (placed) {
        included.push({ layer, id, under: placed.under, origin: placed.origin });
      } else {
        const rejection = plan.rejected.find(row => row.layer === layer && row.id === id);
        missing.push({ layer, id, reason: rejection?.reason ?? 'support-missing' });
      }
    }
  }
  included.sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.id - b.id);
  missing.sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.id - b.id);
  return {
    surface: sight.visible.map(row => ({ layer: row.layer, id: row.id, origin: row.origin }))
      .sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.id - b.id),
    included,
    missing,
    demanded: [...demandedKeys].map(value => {
      const [layer, id] = value.split('/');
      return { layer: layer as Layer, id: Number(id) };
    }),
    isSurface: (layer: Layer, id: number) => visibleKeys.has(keyOf(layer, id)),
  };
}

/** 工作台清单中区域成员及其支撑闭包需要、但实际拼装中无法成立的部件。 */
export function missingSupports(board: Board, intake: Intake, plan: Assembly, region: Region) {
  return analyzeArea(board, intake, plan, region).missing;
}

function buildPayloads(intake: Intake, members: IncludedPiece[]): SheetPayload[] {
  const payloads: SheetPayload[] = [];
  for (const layer of LAYERS) {
    const wanted = members.filter(piece => piece.layer === layer);
    if (!wanted.length) {
      continue;
    }
    const admitted = intake.selected[layer];
    if (!admitted) {
      // 缺层原件：不在此夹带任何材料，由缺失清单驱动待补件结论。
      continue;
    }
    const keep = new Set(wanted.map(piece => piece.id));
    const sheet: Sheet = {
      edition: admitted.sheet.edition,
      layer,
      pieces: admitted.sheet.pieces.filter(piece => keep.has(piece.id))
        .sort((a, b) => a.id - b.id),
    };
    if (sheet.pieces.length !== wanted.length) {
      throw new RangeError('区域成员与原件部件无法一一对应');
    }
    const origins = new Set(wanted.map(piece => piece.origin));
    if (origins.size !== 1 || admitted.fingerprint !== [...origins][0]) {
      throw new RangeError('区域成员来源与选中原件不一致');
    }
    const trimmed = packSheet(sheet);
    payloads.push({
      layer,
      edition: sheet.edition,
      serial: admitted.serial,
      sourceDigest: admitted.fingerprint,
      trimmed,
      members: sheet.pieces.map(piece => piece.id),
    });
  }
  return payloads;
}

interface HandoffDocument {
  format: 'area-handoff';
  station: string | null;
  edition: number;
  region: Region;
  board: { width: number; height: number; required: Record<Layer, number[]> };
  surface: { layer: Layer; id: number; origin: string }[];
  members: IncludedPiece[];
  missing: { layer: Layer; id: number; reason: string }[];
  payloads: { layer: Layer; edition: number; serial: string; sourceDigest: string;
    trimmedDigest: string; bytes: number; members: number[] }[];
  participant: string;
  tries: Tryout[];
  notes: InspectionNote[];
}

function lengths(a: number, b: number) {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(a, 0);
  bytes.writeUInt32LE(b, 4);
  return bytes;
}

/** 教师侧：仅围绕授权区域生成可独立复核的交接件。 */
export function sendArea(input: HandoffInput): Buffer {
  const station = validateStation(input.station);
  const region = validateRegion(input.region);
  const board = readBoard(input.board);
  const intake = acceptDeliveries(input.arrivals, board.edition);
  const plan = assemblyPlan(intake, board);
  const selection = analyzeArea(board, intake, plan, region);
  const payloads = buildPayloads(intake, selection.included);

  const memberKeys = new Set(selection.included.map(piece => keyOf(piece.layer, piece.id))
    .concat(selection.missing.map(piece => keyOf(piece.layer, piece.id))));
  // 区域动作子集重映射为连续 index，并同步重写复检单关联的试贴序号。
  const scoped = input.actions.filter(action => memberKeys.has(keyOf(action.layer, action.piece)));
  if (scoped.length > MAX_TRIES) {
    throw new RangeError('区域试贴记录超出交接预算');
  }
  const indexMap = new Map<number, number>();
  const tries: Tryout[] = scoped.map((action, position) => {
    indexMap.set(action.index, position + 1);
    return { ...action, index: position + 1 };
  });
  const notes = input.notes
    .filter(note => memberKeys.has(keyOf(note.layer, note.piece)))
    .map(note => {
      const mapped = indexMap.get(note.checkedIndex);
      return mapped === undefined ? note : { ...note, checkedIndex: mapped };
    });
  if (notes.length > MAX_NOTES) {
    throw new RangeError('区域复检单超出交接预算');
  }

  const document: HandoffDocument = {
    format: 'area-handoff',
    station: station ?? null,
    edition: board.edition,
    region,
    board: {
      width: board.width,
      height: board.height,
      required: Object.fromEntries(LAYERS.map(layer =>
        [layer, [...board.required[layer]].sort((a, b) => a - b)])) as Record<Layer, number[]>,
    },
    surface: selection.surface,
    members: selection.included,
    missing: selection.missing,
    payloads: payloads.map(payload => ({
      layer: payload.layer,
      edition: payload.edition,
      serial: payload.serial,
      sourceDigest: payload.sourceDigest,
      trimmedDigest: sha(payload.trimmed).toString('hex'),
      bytes: payload.trimmed.length,
      members: payload.members,
    })),
    participant: input.participant,
    tries,
    notes,
  };
  const header = Buffer.from(JSON.stringify(document), 'utf-8');
  if (header.length > MAX_REGION_BYTES) {
    throw new RangeError('区域交接说明超出预算');
  }

  const blocks: Buffer[] = [];
  let total = MAGIC.length + 8 + header.length + HASH;
  for (const payload of payloads) {
    const name = Buffer.from(payload.layer, 'ascii');
    const head = Buffer.concat([Buffer.from([name.length]), name,
      lengths(payload.trimmed.length, payload.members.length),
      sha(payload.trimmed), sha(header)]);
    total += head.length + payload.trimmed.length;
    blocks.push(head, payload.trimmed);
  }
  if (total > MAX_HANDOFF) {
    throw new RangeError('区域交接件过大');
  }
  const body = Buffer.concat([MAGIC, lengths(header.length, payloads.length), header, ...blocks]);
  return Buffer.concat([body, sha(body)]);
}

export interface AreaDecision {
  fingerprint: string;
  station: string | null;
  edition: number;
  expectedEdition: number | null;
  region: Region;
  decision: 'display' | 'view-only' | 'pending-parts';
  reasons: string[];
  surface: ReturnType<typeof surveySurface>;
  supports: { layer: Layer; id: number; under: number; origin: string; surface: boolean }[];
  inspection: ReturnType<typeof resolveInspections>;
  audit: {
    payloadLayers: Layer[];
    memberCount: number;
    sheetPieceCount: number;
    extraneousPieces: { layer: Layer; id: number }[];
    unbackedMembers: { layer: Layer; id: number }[];
    missing: { layer: Layer; id: number; reason: string }[];
    payloadDigestsMatch: boolean;
  };
}

function readDocument(raw: Buffer) {
  if (raw.length < MAGIC.length + 8 + HASH || raw.length > MAX_HANDOFF) {
    throw new RangeError('区域交接件长度不符');
  }
  const body = raw.subarray(0, -HASH);
  if (!sha(body).equals(raw.subarray(-HASH))) {
    throw new RangeError('区域交接件摘要不符');
  }
  if (!body.subarray(0, 4).equals(MAGIC)) {
    throw new RangeError('区域交接件格式不明');
  }
  const headerLength = body.readUInt32LE(4);
  const payloadCount = body.readUInt32LE(8);
  if (!headerLength || headerLength > MAX_REGION_BYTES || payloadCount > LAYERS.length) {
    throw new RangeError('区域交接件表头无效');
  }
  const headerEnd = MAGIC.length + 8 + headerLength;
  if (headerEnd > body.length) {
    throw new RangeError('区域交接件截断于说明段');
  }
  const headerBytes = body.subarray(MAGIC.length + 8, headerEnd);
  const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes)) as HandoffDocument;
  let offset = headerEnd;
  const sheets = new Map<Layer, Sheet>();
  let digestsMatch = true;
  const seenLayers = new Set<Layer>();
  for (let i = 0; i < payloadCount; i++) {
    const nameWidth = body[offset]!;
    offset += 1;
    if (nameWidth !== 1 || offset + 7 + HASH * 2 > body.length) {
      throw new RangeError('区域交接件截断于层原件头');
    }
    const layer = body.subarray(offset, offset + nameWidth).toString('ascii') as Layer;
    offset += nameWidth;
    const sheetBytes = body.readUInt32LE(offset);
    const memberCount = body.readUInt32LE(offset + 4);
    offset += 8;
    const sheetDigest = body.subarray(offset, offset + HASH);
    const headerDigest = body.subarray(offset + HASH, offset + HASH * 2);
    offset += HASH * 2;
    if (!LAYERS.includes(layer) || seenLayers.has(layer) || !sheetBytes || memberCount < 1
        || offset + sheetBytes > body.length) {
      throw new RangeError('区域交接件的层原件登记无效');
    }
    seenLayers.add(layer);
    const trimmed = Buffer.from(body.subarray(offset, offset + sheetBytes));
    offset += sheetBytes;
    if (!sha(trimmed).equals(sheetDigest) || !sha(headerBytes).equals(headerDigest)) {
      digestsMatch = false;
    }
    sheets.set(layer, openSheet(trimmed));
  }
  if (offset !== body.length) {
    throw new RangeError('区域交接件尾部有未登记资料');
  }
  return { document, sheets, digestsMatch, fingerprint: sha(raw).toString('hex') };
}

/** 学生侧：在没有完整套件的终端独立复算区域复检决定。 */
export function receiveArea(raw: Buffer, expectedEdition?: number): AreaDecision {
  const { document, sheets, digestsMatch, fingerprint } = readDocument(raw);
  const region = validateRegion(document.region);
  const reasons: string[] = [];
  if (!digestsMatch) {
    reasons.push('层原件或交接说明摘要不符');
  }
  if (expectedEdition !== undefined && document.edition !== expectedEdition) {
    reasons.push('同坐标原件属于另一版号：期望 ' + expectedEdition + '，实际 ' + document.edition);
  }

  // 用包内修剪层原件重建清点与拼装，只允许区域成员出现。
  const subInputs: Envelope[] = [];
  for (const payload of document.payloads) {
    const sheet = sheets.get(payload.layer);
    if (!sheet) {
      reasons.push('缺少 ' + payload.layer + ' 层修剪原件');
      continue;
    }
    if (sheet.edition !== payload.edition || !/^[a-z][a-z0-9-]{0,31}$/.test(payload.serial)
        || !/^[a-f0-9]{64}$/.test(payload.sourceDigest)) {
      reasons.push(payload.layer + ' 层原件登记信息不完整');
    }
    subInputs.push({
      serial: payload.serial,
      claimedLayer: payload.layer,
      claimedEdition: payload.edition,
      raw: packSheet(sheet),
    });
  }
  // 子工作台只保留需求闭包（成立成员 + 待补件），完整清单中的无关部件不参与复算。
  const scopedRequired = Object.fromEntries(LAYERS.map(layer => [layer, [] as number[]])) as Record<Layer, number[]>;
  for (const member of document.members) {
    scopedRequired[member.layer].push(member.id);
  }
  for (const row of document.missing) {
    scopedRequired[row.layer].push(row.id);
  }
  for (const layer of LAYERS) {
    scopedRequired[layer].sort((a, b) => a - b);
  }
  // 数据来自已通过摘要校验的交接头；区域子工作台允许某些层为空（待补件）。
  const subBoard = readScopedBoard({
    edition: document.edition,
    width: document.board.width,
    height: document.board.height,
    required: scopedRequired,
  });
  // 待补件交接可能没有任何可重建的层原件，此时直接合成空清点。
  const baseIntake: Intake = subInputs.length
    ? acceptDeliveries(subInputs, document.edition)
    : { edition: document.edition, selected: {}, absent: [...LAYERS], oldEditions: [], issues: [], repeats: 0 };
  // 修剪原件重打包后字节摘要不同于完整原件；用包头登记的原件摘要还原来件身份，
  // 使部件 origin、试贴与复检指纹都指向真实原件，而非裁剪产物。
  const intake: Intake = {
    ...baseIntake,
    selected: Object.fromEntries(Object.entries(baseIntake.selected).map(([layer, admitted]) => {
      const payload = document.payloads.find(row => row.layer === layer);
      return [layer, payload ? { ...admitted!, fingerprint: payload.sourceDigest } : admitted];
    })) as Intake['selected'],
  };
  const plan = assemblyPlan(intake, subBoard, true);

  // 夹带审计：修剪原件里只能有区域成员及其支撑闭包，不得有无关部件。
  const declared = new Map<Layer, Set<number>>();
  for (const member of document.members) {
    if (!declared.has(member.layer)) {
      declared.set(member.layer, new Set<number>());
    }
    declared.get(member.layer)!.add(member.id);
  }
  const extraneous: { layer: Layer; id: number }[] = [];
  let sheetPieceCount = 0;
  for (const [layer, sheet] of sheets) {
    sheetPieceCount += sheet.pieces.length;
    const allowed = declared.get(layer) ?? new Set<number>();
    for (const piece of sheet.pieces) {
      if (!allowed.has(piece.id)) {
        extraneous.push({ layer, id: piece.id });
      }
    }
  }
  if (extraneous.length) {
    reasons.push('交接件夹带了不属于授权区域或其支撑链的部件');
  }

  // 成员必须在重建拼装中全部成立，且每个成员都能在修剪原件里定位。
  const placed = new Map(plan.placements.map(piece => [keyOf(piece.layer, piece.id), piece]));
  const unbacked: { layer: Layer; id: number }[] = [];
  for (const member of document.members) {
    if (!placed.has(keyOf(member.layer, member.id))) {
      unbacked.push({ layer: member.layer, id: member.id });
    }
  }
  if (unbacked.length) {
    reasons.push('区域成员缺少成立的边界支撑，结论落回待补件');
  }
  for (const row of document.missing) {
    reasons.push('待补件：' + row.layer + ' 层 ' + row.id + ' 号（' + row.reason + '）');
  }

  const surface = surveySurface(plan, region);
  const supports = document.members.map(member => ({
    layer: member.layer,
    id: member.id,
    under: member.under,
    origin: member.origin,
    surface: document.surface.some(row => row.layer === member.layer && row.id === member.id),
  }));

  // 独立复算试贴与复检：只使用包内的区域动作子集。
  const outcome = verifyTryout(plan, document.participant, document.tries);
  const inspection = resolveInspections(intake, plan, outcome, document.notes);
  const memberKeys = new Set(document.members.map(member => keyOf(member.layer, member.id)));
  const memberRows = inspection.rows.filter(row => memberKeys.has(keyOf(row.layer, row.piece)));
  const pendingMembers = memberRows.filter(row => row.status !== 'cleared');
  if (pendingMembers.length) {
    reasons.push('区域内尚有 ' + pendingMembers.length + ' 个成员未完成有效独立复检，只能看图');
  }
  if (inspection.discardedNotes.length) {
    reasons.push('有 ' + inspection.discardedNotes.length + ' ' + '张复检单无法关联本区域试贴动作');
  }

  const structuralBlocked = !digestsMatch || unbacked.length > 0 || document.missing.length > 0
    || extraneous.length > 0
    || (expectedEdition !== undefined && document.edition !== expectedEdition);
  const decision: AreaDecision['decision'] = structuralBlocked
    ? 'pending-parts'
    : pendingMembers.length
      ? 'view-only'
      : 'display';

  return {
    fingerprint,
    station: document.station,
    edition: document.edition,
    expectedEdition: expectedEdition ?? null,
    region,
    decision,
    reasons: [...new Set(reasons)],
    surface,
    supports,
    inspection,
    audit: {
      payloadLayers: [...sheets.keys()].sort((a, b) => a.localeCompare(b, 'en')),
      memberCount: document.members.length,
      sheetPieceCount,
      extraneousPieces: extraneous,
      unbackedMembers: unbacked,
      missing: document.missing,
      payloadDigestsMatch: digestsMatch,
    },
  };
}
