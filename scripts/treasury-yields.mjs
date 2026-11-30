// Treasury's published constant-maturity par yields, in percent, by US observation date.
export function parseTreasuryYields(csv) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const columns = header.split(',').map(label => label.trim().replace(/^"|"$/g, ''));
  const [dateColumn, tenYear, thirtyYear] = ['Date', '10 Yr', '30 Yr'].map(label => columns.indexOf(label));
  if ([dateColumn, tenYear, thirtyYear].includes(-1)) throw new Error('Unrecognized Treasury par yield CSV header');

  const rows = [];
  for (const line of lines) {
    const cells = line.split(',');
    const date = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(cells[dateColumn]);
    const rates = [cells[tenYear], cells[thirtyYear]];
    if (!date || !rates.every(rate => /^\d+(\.\d+)?$/.test(rate) && Number(rate) <= 15)) continue;
    const isoDate = `${date[3]}-${date[1]}-${date[2]}`;
    const timestamp = Date.parse(isoDate);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(isoDate)) {
      rows.push([isoDate, ...rates.map(Number)]);
    }
  }
  return rows;
}

export async function fetchTreasuryYields(month) {
  const url = `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/all/${month}?_format=csv&field_tdr_date_value_month=${month}&page=&type=daily_treasury_yield_curve`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Treasury par yields HTTP ${response.status}`);
  return parseTreasuryYields(await response.text());
}

// Only keep Treasury observations that at least one FRED series has yet to publish.
export function pendingTreasuryYields(fredThrough, asOf, cached, fresh) {
  const rows = new Map();
  for (const row of [...cached, ...fresh]) {
    if (row[0] > fredThrough && row[0] <= asOf) rows.set(row[0], row);
  }
  return [...rows.values()].sort(([a], [b]) => a.localeCompare(b));
}
