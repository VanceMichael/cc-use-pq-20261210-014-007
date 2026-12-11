import assert from 'node:assert/strict';
import {review,issueReceipt,reopenReceipt} from '../src/archive/kit-receipt.js';
import {attendance,sceneOf} from '../src/desk/inspection.js';
import {sendArea,receiveArea} from '../src/archive/area-handoff.js';
import {board,damaged,logFor,materials} from '../tests/material.js';

const inputs=materials();
const log=logFor(inputs);
const good=review(board,inputs,'tester',log);
assert.equal(good.outcome.confirmed,true);
assert.deepEqual(good.plan.placements.map(row=>row.id),[1,2,11,21]);
const broken=[inputs[0]!,damaged(inputs[1]!),inputs[2]!];
const held=review(board,broken,'tester',log);
assert.deepEqual(held.plan.placements.map(row=>row.id),[1,2]);
assert.deepEqual(held.plan.rejected.map(row=>row.reason),['missing-piece','support-missing']);
assert.equal(attendance(held.intake,held.plan).layers[1]?.issues[0]?.code,'damaged');
const packed=issueReceipt(board,inputs,'tester',log);
const accepted=reopenReceipt(packed);
assert.equal(accepted.outcome.fingerprint,good.outcome.fingerprint);
assert.deepEqual(sceneOf(accepted.plan,{x:18,y:9,width:3,height:2}).map(x=>x.id),[2,11,21]);

// 授权区域交接：只含区域表面件 C/21 及其真实支撑 B/11、A/1，区域外 A/2 不进包。
const region={x:18,y:9,width:6,height:8};
const notes=log.filter(row=>row.kind==='review').map(row=>({
  id:'check-'+row.index,piece:row.piece,layer:row.layer,lotFingerprint:row.fingerprint,
  inspector:'staff',observation:'accept' as const,comment:'',checkedIndex:row.index,
}));
const handoff=sendArea({board,arrivals:inputs,participant:'tester',actions:log,notes,region,station:'north'});
assert.equal(handoff.includes(inputs[0]!.raw),false);
const decision=receiveArea(handoff,board.edition);
assert.equal(decision.decision,'display');
assert.deepEqual(decision.supports.map(row=>row.layer+'/'+row.id),['A/1','B/11','C/21']);
assert.deepEqual(decision.audit.extraneousPieces,[]);
// 同坐标另一版原件：期望版号不符时必须落回待补件。
const otherEdition=materials(9);
const panelNine={...board,edition:9};
const otherHandoff=sendArea({board:panelNine,arrivals:otherEdition,participant:'tester',
  actions:logFor(otherEdition,panelNine),notes:logFor(otherEdition,panelNine)
  .filter(row=>row.kind==='review').map(row=>({id:'check-'+row.index,piece:row.piece,layer:row.layer,
    lotFingerprint:row.fingerprint,inspector:'staff',observation:'accept' as const,comment:'',
    checkedIndex:row.index})),region,station:'other'});
assert.equal(receiveArea(otherHandoff,board.edition).decision,'pending-parts');

console.log(JSON.stringify({assembled:good.plan.placements.length,problems:held.plan.rejected.length,
  receipt:accepted.receipt,reviewed:accepted.outcome.accepted.length,
  area:decision.decision,areaMembers:decision.audit.memberCount,
  otherEdition:receiveArea(otherHandoff,board.edition).decision}));
