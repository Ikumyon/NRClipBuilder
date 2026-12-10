import type { Position } from "./types.ts";

type Distance = (first: Position, second: Position) => number;
type Elevation = (position: Position) => Promise<number>;

export function lineLength(line: Position[], distance: Distance): number {
  return line
    .slice(1)
    .reduce((length, point, index) => length + distance(line[index], point), 0);
}

type Endpoint = { line: Position[]; side: 0 | 1 };

export function continuousLineNetwork(lines: Position[][], distance: Distance) {
  const endpoints = new Map<string, Endpoint[]>();
  const key = (point: Position) =>
    `${point[0].toFixed(7)},${point[1].toFixed(7)}`;
  for (const line of lines) {
    for (const side of [0, 1] as const) {
      const point = side === 0 ? line[0] : line.at(-1)!;
      const coordinate = key(point);
      const entries = endpoints.get(coordinate) ?? [];
      entries.push({ line, side });
      endpoints.set(coordinate, entries);
    }
  }

  function outerEndpoint(line: Position[], side: 0 | 1) {
    let point = side === 0 ? line[0] : line.at(-1)!;
    let length = 0;
    const parts: Endpoint[] = [];
    const seen = new Set([line]);
    for (;;) {
      const next = (endpoints.get(key(point)) ?? []).filter(
        (endpoint) => endpoint.line !== line,
      );
      if (next.length === 0) return { point, length, parts };
      if (next.length !== 1 || seen.has(next[0].line)) {
        throw new Error("ambiguous_line");
      }
      const step = next[0];
      parts.push(step);
      line = step.line;
      seen.add(line);
      length += lineLength(line, distance);
      point = step.side === 0 ? line.at(-1)! : line[0];
    }
  }

  function span(line: Position[]) {
    const start = outerEndpoint(line, 0).parts.reverse();
    const end = outerEndpoint(line, 1).parts;
    const oriented = [
      ...start.map(({ line, side }) =>
        side === 0 ? line.slice().reverse() : line,
      ),
      line,
      ...end.map(({ line, side }) =>
        side === 1 ? line.slice().reverse() : line,
      ),
    ];
    return {
      parts: [
        ...start.map((part) => part.line),
        line,
        ...end.map((part) => part.line),
      ],
      coordinates: oriented.flatMap((part, index) =>
        index ? part.slice(1) : part,
      ),
    };
  }

  async function profile(line: Position[], sample: Elevation) {
    const start = outerEndpoint(line, 0);
    const end = outerEndpoint(line, 1);
    const length = start.length + lineLength(line, distance) + end.length;
    const [first, last] = await Promise.all([
      sample(start.point),
      sample(end.point),
    ]);
    return (offset: number) =>
      length > 0
        ? first + ((last - first) * (start.length + offset)) / length
        : first;
  }

  return Object.assign(profile, { span });
}
