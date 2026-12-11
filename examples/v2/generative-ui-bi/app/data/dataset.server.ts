/**
 * The sample data of Northwind Cloud, a made-up B2B SaaS company. It is
 * generated from a fixed seed, so every run has the same figures, and
 * "today" is fixed at 2026-12-01: the data runs from 2025-01-01 to
 * 2026-11-30.
 *
 * Built in patterns, so the questions of the demo have something to find:
 * - bookings grow about 20% a year, with a strong Q4 and end-of-quarter pushes;
 * - EMEA drops in Q3 2026, mostly because its Outbound SDR team shrank;
 * - APAC grows fastest in 2026;
 * - churn falls slowly through 2026, except a spike in SMB in 2026-08.
 */

export const TODAY = "2026-12-01";
export const DATA_START = "2025-01-01";
export const DATA_END = "2026-11-30";

export const REGIONS = ["NA", "EMEA", "APAC", "LATAM"] as const;
export const PRODUCTS = [
  "Core Platform",
  "Analytics",
  "Security Suite",
  "Integrations",
  "Support Plus",
] as const;
export const SEGMENTS = ["Enterprise", "Mid-Market", "SMB"] as const;
export const CHANNELS = [
  "Direct",
  "Partner",
  "Self-serve",
  "Outbound SDR",
] as const;
export const BUDGET_LINES = [
  "Paid search",
  "Events",
  "Content",
  "Partner marketing",
  "Brand",
] as const;

export interface Deal {
  id: string;
  date: string;
  customer: string;
  region: (typeof REGIONS)[number];
  product: (typeof PRODUCTS)[number];
  segment: (typeof SEGMENTS)[number];
  channel: (typeof CHANNELS)[number];
  owner: string;
  amount: number;
}

export interface PipelineRecord {
  date: string;
  region: (typeof REGIONS)[number];
  channel: (typeof CHANNELS)[number];
  segment: (typeof SEGMENTS)[number];
  amount: number;
}

export interface CustomerMonth {
  /** The first day of the month. */
  date: string;
  region: (typeof REGIONS)[number];
  segment: (typeof SEGMENTS)[number];
  startCustomers: number;
  churned: number;
  added: number;
}

export interface BudgetRecord {
  /** The first day of the month. */
  date: string;
  line: (typeof BUDGET_LINES)[number];
  amount: number;
}

// ---- Deterministic randomness ----

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = mulberry32(20261201);

function normal() {
  const u = 1 - random();
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function poisson(mean: number) {
  const limit = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= random();
  } while (p > limit);
  return k - 1;
}

function pick<T>(items: readonly T[], weights: readonly number[]): T {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  for (let index = 0; index < items.length; index++) {
    roll -= weights[index];
    if (roll <= 0) return items[index];
  }
  return items[items.length - 1];
}

// ---- Calendar ----

export function isoDay(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDay(date);
}

function eachDay(from: string, to: string) {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

// ---- Names ----

const FIRST = [
  "Blue",
  "North",
  "Silver",
  "Red",
  "Open",
  "Bright",
  "Clear",
  "Swift",
  "Stone",
  "Green",
  "Iron",
  "Sun",
  "Harbor",
  "Cedar",
  "Summit",
  "River",
  "Maple",
  "Atlas",
  "Pine",
  "Lumen",
];
const SECOND = [
  "field",
  "line",
  "path",
  "gate",
  "bridge",
  "point",
  "wave",
  "works",
  "forge",
  "peak",
  "stack",
  "yard",
  "craft",
  "light",
  "mark",
];
const KIND = [
  "Logistics",
  "Health",
  "Bank",
  "Retail",
  "Energy",
  "Labs",
  "Foods",
  "Media",
  "Freight",
  "Insurance",
  "Systems",
  "Robotics",
  "Travel",
  "Studios",
];
const OWNERS = [
  "Priya Natarajan",
  "Marco Silva",
  "Hannah Becker",
  "Kenji Watanabe",
  "Amara Okafor",
  "Lucas Moreau",
  "Sofia Lindqvist",
  "Diego Ramírez",
  "Grace Liu",
  "Tomás Novak",
  "Elena Petrova",
  "Sam Carter",
];

function customerName() {
  return `${FIRST[Math.floor(random() * FIRST.length)]}${SECOND[Math.floor(random() * SECOND.length)]} ${KIND[Math.floor(random() * KIND.length)]}`;
}

// ---- Generation ----

const MONTH_FACTOR = [
  0.85, 0.9, 1.05, 0.9, 0.95, 1.1, 0.9, 0.85, 1.1, 1.0, 1.05, 1.3,
];
const REGION_RATE: Record<string, number> = {
  NA: 5.2,
  EMEA: 3.4,
  APAC: 1.9,
  LATAM: 1.0,
};
const SEGMENT_MEAN: Record<string, number> = {
  Enterprise: 82000,
  "Mid-Market": 24000,
  SMB: 5200,
};

function dealRate(day: string, region: string) {
  const date = new Date(`${day}T00:00:00Z`);
  const years =
    (date.getTime() - Date.parse("2025-01-01T00:00:00Z")) / (365.25 * 86400000);
  const weekday = date.getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? 0.15 : 1;
  const month = date.getUTCMonth();
  const dayOfMonth = date.getUTCDate();
  // The last two weeks of a quarter close more.
  const quarterEnd = month % 3 === 2 && dayOfMonth >= 15 ? 1.3 : 1;
  let rate =
    REGION_RATE[region] *
    (1 + 0.2 * years) *
    MONTH_FACTOR[month] *
    weekend *
    quarterEnd;
  if (region === "APAC" && day >= "2026-01-01") rate *= 1.35;
  if (region === "EMEA" && day >= "2026-07-01" && day <= "2026-09-30")
    rate *= 0.82;
  return rate;
}

function generateDeals(): Deal[] {
  const deals: Deal[] = [];
  let next = 1;
  for (const day of eachDay(DATA_START, DATA_END)) {
    for (const region of REGIONS) {
      const count = poisson(dealRate(day, region));
      for (let index = 0; index < count; index++) {
        const segment = pick(SEGMENTS, [0.15, 0.35, 0.5]);
        const channel =
          segment === "SMB"
            ? pick(CHANNELS, [0.15, 0.15, 0.55, 0.15])
            : pick(CHANNELS, [0.45, 0.25, 0, 0.3]);
        // EMEA's Outbound SDR team shrank in Q3 2026: most of its deals are gone.
        if (
          region === "EMEA" &&
          channel === "Outbound SDR" &&
          day >= "2026-07-01" &&
          day <= "2026-09-30" &&
          random() < 0.6
        ) {
          continue;
        }
        const product = pick(PRODUCTS, [0.38, 0.2, 0.17, 0.15, 0.1]);
        const amount =
          Math.round(
            (SEGMENT_MEAN[segment] * Math.exp(0.55 * normal() - 0.15)) / 50,
          ) * 50;
        deals.push({
          id: `D-${String(next++).padStart(5, "0")}`,
          date: day,
          customer: customerName(),
          region,
          product,
          segment,
          channel,
          owner: OWNERS[Math.floor(random() * OWNERS.length)],
          amount: Math.max(500, amount),
        });
      }
    }
  }
  return deals;
}

function generatePipeline(deals: Deal[]): PipelineRecord[] {
  // New pipeline runs about 3.1x bookings, a month ahead of them.
  const records: PipelineRecord[] = [];
  for (const deal of deals) {
    const date = addDays(deal.date, -30);
    if (date < DATA_START) continue;
    records.push({
      date,
      region: deal.region,
      channel: deal.channel,
      segment: deal.segment,
      amount: Math.round((deal.amount * (2.6 + random())) / 10) * 10,
    });
  }
  return records;
}

function generateCustomers(): CustomerMonth[] {
  const months: CustomerMonth[] = [];
  const base: Record<string, Record<string, number>> = {
    NA: { Enterprise: 210, "Mid-Market": 820, SMB: 2600 },
    EMEA: { Enterprise: 140, "Mid-Market": 540, SMB: 1700 },
    APAC: { Enterprise: 60, "Mid-Market": 260, SMB: 900 },
    LATAM: { Enterprise: 25, "Mid-Market": 120, SMB: 480 },
  };
  const churnBase: Record<string, number> = {
    Enterprise: 0.006,
    "Mid-Market": 0.012,
    SMB: 0.028,
  };
  for (let year = 2025; year <= 2026; year++) {
    for (let month = 0; month < 12; month++) {
      if (year === 2026 && month === 11) break;
      const date = `${year}-${String(month + 1).padStart(2, "0")}-01`;
      const monthsIn = (year - 2025) * 12 + month;
      for (const region of REGIONS) {
        for (const segment of SEGMENTS) {
          const startCustomers = base[region][segment];
          let rate =
            churnBase[segment] *
            (1 - 0.012 * monthsIn) *
            (0.9 + 0.2 * random());
          if (segment === "SMB" && date === "2026-08-01") rate *= 1.9;
          const churned = Math.round(startCustomers * rate);
          const added = Math.round(
            startCustomers * (rate + 0.012 + 0.006 * random()),
          );
          months.push({
            date,
            region,
            segment,
            startCustomers,
            churned,
            added,
          });
          base[region][segment] = startCustomers - churned + added;
        }
      }
    }
  }
  return months;
}

function generateBudget(): BudgetRecord[] {
  const records: BudgetRecord[] = [];
  const monthly: Record<string, number> = {
    "Paid search": 180000,
    Events: 120000,
    Content: 60000,
    "Partner marketing": 75000,
    Brand: 45000,
  };
  for (let year = 2025; year <= 2026; year++) {
    for (let month = 0; month < 12; month++) {
      const date = `${year}-${String(month + 1).padStart(2, "0")}-01`;
      for (const line of BUDGET_LINES) {
        const growth = year === 2026 ? 1.12 : 1;
        const eventsSeason =
          line === "Events" && (month === 4 || month === 9) ? 2.2 : 1;
        records.push({
          date,
          line,
          amount:
            Math.round(
              (monthly[line] *
                growth *
                eventsSeason *
                (0.92 + 0.16 * random())) /
                100,
            ) * 100,
        });
      }
    }
  }
  return records;
}

export const DEALS = generateDeals();
export const PIPELINE = generatePipeline(DEALS);
export const CUSTOMERS = generateCustomers();
export const BUDGET = generateBudget();
