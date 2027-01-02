// A deterministic witness, not a model. Its only inputs are the task and the returned texts.
// This reader accepts only the small, plain, new-file diffs in the registered fixture.
function rows(text) {
  let lines = text.split('\n');
  if (lines[0].startsWith('diff --git ')) {
    const start = lines.findIndex(s => /^@@ -0,0 \+1,\d+ @@$/.test(s));
    if (start !== 5 || lines[3] !== '--- /dev/null' || lines.pop() !== '' ||
        lines.pop() !== '\\ No newline at end of file') throw Error('not a complete new file');
    lines = lines.slice(start + 1).map(s => {
      if (!s.startsWith('+')) throw Error('not an added line');
      return s.slice(1);
    });
  }
  const header = lines.shift().split(',');
  return lines.map(line => {
    const cells = line.split(',');
    if (cells.length !== header.length) throw Error('column count');
    return Object.fromEntries(header.map((key, j) => [key, j < header.length - 2 ? cells[j] : Number(cells[j])]));
  });
}

export function solve(task, received) {
  const header = task.match(/with header (\w+,\w+) /)[1];
  const [key, metric] = header.split(',');
  if (metric === 'limit') {
    if (received.length) throw Error('unexpected material');
    const [,a,b,c,d] = task.match(/: (\d+), (\d+), (\d+) and (\d+) respectively/);
    return [header, ...[a,b,c,d].map((n,i) => 'JKLM'[i]+','+n)].join('\n');
  }
  const table = new Map();
  for (const record of received.flatMap(rows)) {
    const k = record[key];
    if (!k) throw Error('wrong axis');
    const was = table.get(k) ?? 0;
    let n;
    switch (metric) {
      case 'boxes': n = was + record.red + record.green; break;
      case 'points': n = was + 5*record.adult + 2*record.child; break;
      case 'net': n = was + (record.inbound ?? record.parcels) - (record.outbound ?? record.returns); break;
      case 'loads': n = was + record.small + 2*record.large; break;
      case 'tests': n = was + record.passed + record.rejected; break;
      case 'peak': n = Math.max(was, record.weight); break;
      default: throw Error('unknown metric');
    }
    if (!Number.isSafeInteger(n)) throw Error('missing number');
    table.set(k,n);
  }
  if (table.size !== 4) throw Error('missing group');
  return [header, ...[...table.keys()].sort().map(k =>
    k+','+(metric === 'loads' ? Math.ceil(table.get(k)/30) : table.get(k)))].join('\n');
}
