// Only recognize explicit, completed claims with a quoted path. A missing
// observation is not proof that a file was unchanged, so callers should label
// these as unverified rather than false.
export function fileEditClaims(text) {
  if (typeof text !== 'string') return [];
  const claims = [];
  // Code samples are not statements about work the agent performed.
  let fence = null;
  text = text.split('\n').map((line) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return '';
    }
    if (marker) { fence = marker[1]; return ''; }
    return line;
  }).join('\n');
  const pattern = /(?:^|[.!?\n]\s*)(?:I\s+|we\s+)?(?:updated|edited|modified|changed)\s+(?:the\s+file\s+)?`([^`\n]+)`/gi;
  for (const match of text.matchAll(pattern)) {
    // The rest of this sentence can turn an apparent claim into a question
    // or a conditional; do not present those as completed edits.
    const suffix = text.slice(match.index + match[0].length).split(/[.!\n]/, 1)[0];
    if (/\?|\b(?:if|unless|when|would|could|should|might|may)\b/i.test(suffix)) continue;
    const path = match[1];
    if (!/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..') || !path.includes('.')) continue;
    claims.push(path.replace(/^\.\//, ''));
  }
  return [...new Set(claims)];
}

export function checkFileClaims(text, snapshots) {
  const known = snapshots.filter(Boolean);
  // Without any snapshots we have no evidence to compare against.
  if (!known.length) return [];
  const files = new Set(known.flatMap((snapshot) => (snapshot.changes ?? []).map((change) => String(change.path ?? '').replace(/^\.\//, ''))));
  return fileEditClaims(text).filter((path) => !files.has(path)).map((path) => ({ path, observedSnapshots: known.length }));
}
