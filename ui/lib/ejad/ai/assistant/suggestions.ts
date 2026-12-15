// Suggested questions for an empty assistant chat (Phase AI-2), built from
// the workspace's real channels and measurements (list_measurements and
// list_connections results) without calling the model. The browser turns
// each { key, vars } into a sentence in the user's language.

export const SUGGESTION_KEYS = [
  "warmest",
  "temperatureOf",
  "offline",
  "power",
  "humidity",
  "alarms",
  "channelSummary",
  "whatData",
  "listDevices",
  "recent",
  "turnOn",
] as const;

export type SuggestionKey = (typeof SUGGESTION_KEYS)[number];

export type Suggestion = {
  key: SuggestionKey;
  vars: Record<string, string>;
  /** Proposes a command (shown to Operators and Admins only). */
  command?: boolean;
};

export const MIN_SUGGESTIONS = 4;
export const MAX_SUGGESTIONS = 6;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;

/** Longest device or channel name put into a suggestion. */
const MAX_NAME = 60;
const short = (name: string) => [...name].slice(0, MAX_NAME).join("");

type Measurement = {
  channel: string;
  device: string | null;
  /** The part after "<device>:", lower case. */
  kind: string;
  bool: boolean;
};

/** Measurements from a list_measurements result. */
export function measurementsOf(data: unknown): Measurement[] {
  if (!isObj(data)) return [];
  return arr(data.channels).flatMap((channel) => {
    if (!isObj(channel)) return [];
    const channelName = str(channel.channel);
    if (!channelName) return [];
    return arr(channel.measurements).flatMap((m) => {
      if (!isObj(m)) return [];
      const name = str(m.name);
      if (!name) return [];
      const at = name.lastIndexOf(":");
      return [
        {
          channel: channelName,
          device: at > 0 ? name.slice(0, at) : null,
          kind: (at >= 0 ? name.slice(at + 1) : name).toLowerCase(),
          bool: typeof m.latestValue === "boolean",
        },
      ];
    });
  });
}

const TEMPERATURE = /temp/;
const HUMIDITY = /humid|^rh$/;
const POWER = /power|watt|energy|current|kwh/;
const ALARM = /gas|smoke|leak|alarm|door|motion|co2|flood|fire|intrus/;

/**
 * Devices that can be controlled: they subscribe on a channel where another
 * device publishes (list_connections result without a device filter).
 */
export function controllableDevices(data: unknown): string[] {
  if (!isObj(data)) return [];
  const out: string[] = [];
  for (const channel of arr(data.channels)) {
    if (!isObj(channel)) continue;
    const publishers = arr(channel.publishers)
      .filter(isObj)
      .map((d) => str(d.id));
    for (const sub of arr(channel.subscribers)) {
      if (!isObj(sub)) continue;
      const name = str(sub.name);
      if (name && publishers.some((id) => id && id !== sub.id)) out.push(name);
    }
  }
  return [...new Set(out)];
}

/** 4 to 6 suggestions; a command only when `canCommand`. */
export function buildSuggestions(input: {
  measurements: unknown;
  connections: unknown;
  canCommand: boolean;
}): Suggestion[] {
  const all = measurementsOf(input.measurements);
  const numeric = all.filter((m) => !m.bool);
  const read: Suggestion[] = [];
  const label = (m: Measurement) => short(m.device ?? m.channel);

  const temps = numeric.filter((m) => TEMPERATURE.test(m.kind));
  const tempDevices = new Set(temps.map(label));
  if (tempDevices.size >= 2) read.push({ key: "warmest", vars: {} });
  else if (temps[0])
    read.push({ key: "temperatureOf", vars: { device: label(temps[0]) } });

  if (all.length > 0) read.push({ key: "offline", vars: {} });

  const power =
    numeric.find((m) => /power|watt/.test(m.kind)) ??
    numeric.find((m) => POWER.test(m.kind));
  if (power) read.push({ key: "power", vars: {} });

  const humidity = numeric.find((m) => HUMIDITY.test(m.kind));
  if (humidity)
    read.push({ key: "humidity", vars: { device: label(humidity) } });

  if (all.some((m) => ALARM.test(m.kind)))
    read.push({ key: "alarms", vars: {} });

  const channels = [...new Set(all.map((m) => short(m.channel)))];
  if (channels[0])
    read.push({ key: "channelSummary", vars: { channel: channels[0] } });

  const command: Suggestion[] = [];
  const target = input.canCommand
    ? controllableDevices(input.connections)[0]
    : undefined;
  if (target)
    command.push({
      key: "turnOn",
      vars: { device: short(target) },
      command: true,
    });

  const fillers: Suggestion[] = [
    { key: "whatData", vars: {} },
    { key: "listDevices", vars: {} },
    { key: "offline", vars: {} },
    { key: "recent", vars: {} },
  ];
  const picked = read.slice(0, MAX_SUGGESTIONS - command.length);
  for (const filler of fillers) {
    if (picked.length + command.length >= MIN_SUGGESTIONS) break;
    if (!picked.some((s) => s.key === filler.key)) picked.push(filler);
  }
  return [...picked, ...command];
}
