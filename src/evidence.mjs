import { PlanRequestRejected } from './errors.mjs';

// 桥接只校验提交记录的结构关系，不读取工作区内容或代替 Codex 判断证据有效性。
export function validateEvidenceReferences(proofs) {
  if (new Set(proofs.map(proof => proof.id)).size !== proofs.length) throw new PlanRequestRejected('EVIDENCE_DUPLICATE: 证据 ID 重复');
}

export function independentlyVerified(proof) {
  return proof.verifiedBy === 'codex' && proof.kind !== 'self-report'
    && (proof.kind !== 'test' || proof.exitCode === (proof.expectedExitCode ?? 0));
}
