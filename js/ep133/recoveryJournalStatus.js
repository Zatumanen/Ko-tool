// Both durable status fields are safety signals. A stale primary status must
// never hide a recorded unresolved write from hydration or local retention.
const journalStarted=(record,phases)=>Array.isArray(record?.journal)&&record.journal.some(entry=>
  phases.includes(String(entry?.phase||''))&&['started','completed','failed'].includes(String(entry?.status||''))
);
const statusesOf=record=>[String(record?.status||''),String(record?.transactionStatus||'')];
export const unresolvedSample=record=>{
  const statuses=statusesOf(record);
  if(statuses.includes('requires-recovery'))return true;
  return statuses.includes('running')&&journalStarted(record,['MUTATE','RECOVERY','FINALIZE']);
};
export const unresolvedProject=record=>{
  const statuses=statusesOf(record);
  if(statuses.some(status=>['requires-recovery','rollback-failed','candidate-written'].includes(status)))return true;
  return statuses.includes('running')&&journalStarted(record,['WRITE','READBACK','RELOAD','VERIFY','ROLLBACK']);
};
