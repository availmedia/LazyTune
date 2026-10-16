// CLI text generation. Betaflight's CLI ignores lines that start with '#'.

const SLIDER_NAMES = /^simplified_/;

function header(meta, title) {
  const lines = [
    `# Avail Tune: ${title}`,
    `# Craft: ${meta.craft || 'unnamed'} | Style: ${meta.style} | Firmware: ${meta.firmware}`,
    `# Log: ${meta.fileName}${meta.logIndex !== undefined ? ` (log ${meta.logIndex + 1})` : ''} | Generated ${meta.date}`,
  ];
  return lines;
}

/** Lines for one set of changes, settings first, sliders last, then apply and save. */
function body(changes) {
  const plain = changes.filter((c) => !SLIDER_NAMES.test(c.name));
  const sliders = changes.filter((c) => SLIDER_NAMES.test(c.name));
  const lines = [];
  for (const c of plain) lines.push(`set ${c.name} = ${c.to}`);
  for (const c of sliders) lines.push(`set ${c.name} = ${c.to}`);
  if (sliders.length) lines.push('simplified_tuning apply');
  return lines;
}

export function buildCli(recs, meta) {
  const changes = recs.flatMap((r) => r.changes);
  if (!changes.length) return '';
  return [
    ...header(meta, 'tuning round'),
    '#',
    '# STEP 1, BACKUP FIRST: in the Betaflight CLI type "diff all", copy everything it prints',
    '# into a text file and keep it. That is your full restore point.',
    '# STEP 2: paste everything below into the CLI and press Enter.',
    '# STEP 3: after flying, hand-feel the motors. Warm is fine, too hot to hold is not.',
    '#',
    ...recs.flatMap((r) => [`# ${r.title}`, ...body(r.changes).filter((l) => l !== 'simplified_tuning apply')]),
    ...(changes.some((c) => SLIDER_NAMES.test(c.name)) ? ['simplified_tuning apply'] : []),
    'save',
    '',
  ].join('\n');
}

/** Puts every changed value back to what the log says it was. */
export function buildUndoCli(recs, meta) {
  const changes = recs.flatMap((r) => r.changes).map((c) => ({ ...c, to: c.from }));
  if (!changes.length) return '';
  return [
    ...header(meta, 'undo this round'),
    '# Puts back the values this round changed. For a full restore, paste your "diff all" backup instead.',
    ...body(changes),
    'save',
    '',
  ].join('\n');
}
