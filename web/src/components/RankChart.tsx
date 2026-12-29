/**
 * One keyword's rank over time, a line per followed app.
 *
 * Its own module, loaded lazily, for the same reason `CardChart` is: the
 * charting library is the heaviest thing the dashboard ships, and the grid
 * above this chart needs none of it.
 *
 * Two things differ from every other plot here, and both are the point of it.
 * The axis is upside down, because first place belongs at the top and a line
 * that climbs should mean the app climbed. And a missing point is a break in
 * the line rather than a value: on a day the app was outside the results there
 * is no rank to draw, and joining across it would invent one.
 */

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatBucketDate, formatCalendarDate } from '../format';

export interface RankSeries {
  key: string;
  name: string;
  /** A CSS custom property reference, so the theme swap is automatic. */
  color: string;
  /** Rank on each day; null is "checked, outside the results". */
  ranks: Array<number | null>;
}

const AXIS_TICK = { fill: 'var(--muted)', fontSize: 10 } as const;

function RankTooltip({
  active,
  label,
  rows,
  series,
  depth,
}: {
  active?: boolean;
  label?: string;
  rows: Array<Record<string, number | string | null>>;
  series: RankSeries[];
  depth: number;
}) {
  if (!active || !label) return null;
  // Read from the row rather than the payload: the payload leaves out a series
  // with no point that day, and "outside the results" is worth saying.
  const row = rows.find((entry) => entry.date === label);
  if (!row) return null;

  return (
    <div className="tooltip">
      <div className="tooltip-date">{formatCalendarDate(label)}</div>
      {series.map((item) => {
        const rank = row[item.key];
        return (
          <div className="tooltip-row" key={item.key}>
            <span className="name">
              <span className="legend-swatch" style={{ background: item.color }} />
              {item.name}
            </span>
            <span className="value">{typeof rank === 'number' ? `#${rank}` : `Not in top ${depth}`}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * A marker only where a line cannot say it: a ranked day with no ranked day
 * either side has no length to draw, and would otherwise vanish. Everywhere
 * else the line is the mark, and a dot on every check is noise.
 */
function isolatedDot(ranks: Array<number | null>, color: string) {
  return (props: { cx?: number; cy?: number; index?: number }) => {
    const { cx, cy, index = -1 } = props;
    const alone =
      typeof ranks[index] === 'number' &&
      typeof ranks[index - 1] !== 'number' &&
      typeof ranks[index + 1] !== 'number';
    if (!alone || cx === undefined || cy === undefined) return <g key={index} />;
    return <circle key={index} cx={cx} cy={cy} r={4} fill={color} stroke="var(--surface-2)" strokeWidth={2} />;
  };
}

export default function RankChart({
  days,
  series,
  depth,
  height = 220,
}: {
  days: string[];
  series: RankSeries[];
  /** How many results a check reads: what "not ranked" is short of. */
  depth: number;
  height?: number;
}) {
  const rows = days.map((day, index) => {
    const row: Record<string, number | string | null> = { date: day };
    for (const item of series) row[item.key] = item.ranks[index] ?? null;
    return row;
  });

  const worst = Math.max(1, ...series.flatMap((item) => item.ranks.filter((rank): rank is number => rank !== null)));
  // Room under the lowest line, and never a scale so tight that a move from
  // 2nd to 3rd looks like a collapse. Ticks land on round ranks, with first
  // place always named: #1, #10, #20 rather than whatever divides the range.
  const step = [2, 5, 10, 20, 25, 50, 100].find((size) => (worst + 1) / size <= 5) ?? 100;
  const floor = Math.max(10, Math.ceil((worst + 1) / step) * step);
  const ticks = [1];
  for (let tick = step; tick <= floor; tick += step) ticks.push(tick);

  return (
    <div className="plot" style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--grid)" strokeDasharray="0" vertical={false} />
          <XAxis
            dataKey="date"
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={{ stroke: 'var(--axis)' }}
            tickFormatter={(value: string) => formatBucketDate(`${value}T12:00:00Z`, 'day')}
            minTickGap={30}
          />
          <YAxis
            reversed
            domain={[1, floor]}
            allowDecimals={false}
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            width={36}
            ticks={ticks}
            interval={0}
            tickFormatter={(value: number) => `#${value}`}
          />
          <Tooltip
            cursor={{ stroke: 'var(--axis)', strokeWidth: 1 }}
            content={<RankTooltip rows={rows} series={series} depth={depth} />}
          />
          {series.map((item) => (
            <Line
              key={item.key}
              type="linear"
              dataKey={item.key}
              stroke={item.color}
              strokeWidth={2}
              dot={isolatedDot(item.ranks, item.color)}
              activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface-1)' }}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
