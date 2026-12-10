import type { Origin } from "../exchange/delivery.js";
import { contains, intersects, type Interval, type Policy } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Duty } from "../rights/filings.js";
import type { Request, Slot } from "./requests.js";

export interface DutyVisit extends Interval {
  id: string;
  post: string;
  district: string;
}

export interface StaffEvidence {
  person: string;
  reference: string;
  version: number;
  begin: number;
  end: number;
  origin: Origin;
}

export interface StaffConflict {
  person: string;
  reason: "overlap" | "handover_gap";
  blocking: string;
  interval: Interval;
  handover: number;
  travel: number;
  need: number;
  have: number;
}

export interface StaffResult {
  post: string;
  district: string;
  visit: Interval;
  reason: "covered" | "missing" | "window";
  candidates: StaffEvidence[];
  selected?: StaffEvidence;
  conflicts?: StaffConflict[];
}

function key(post: string, district: string) {
  return post + "/" + district;
}

function dutyOrder(a: Duty, b: Duty) {
  return order(a.person, b.person) || a.end - b.end || a.begin - b.begin || order(reference(a), reference(b));
}

export class DutyDesk {
  private readonly duties = new Map<string, Duty[]>();
  private readonly visits = new Map<string, DutyVisit[]>();

  constructor(duties: readonly Duty[]) {
    for (const row of duties) {
      const location = key(row.post, row.district);
      const current = this.duties.get(location) ?? [];
      current.push(row);
      this.duties.set(location, current);
    }
  }

  private evidence(row: Duty): StaffEvidence {
    return {
      person: row.person,
      reference: reference(row),
      version: row.version,
      begin: row.begin,
      end: row.end,
      origin: row.origin,
    };
  }

  private travel(policy: Policy, from: string, to: string) {
    const minutes = policy.duty.travel[from + "/" + to];
    if (minutes === undefined) throw new Error("duty travel matrix is incomplete");
    return minutes;
  }

  private conflicts(policy: Policy, person: string, post: string, district: string, visit: Interval): StaffConflict[] {
    const handover = policy.duty.handover;
    const found: StaffConflict[] = [];
    for (const prior of this.visits.get(person) ?? []) {
      const travel = this.travel(policy, prior.district, district);
      const need = handover + travel;
      if (intersects(prior, visit)) {
        found.push({ person, reason: "overlap", blocking: prior.id, interval: { begin: prior.begin, end: prior.end },
          handover, travel, need, have: 0 });
      } else if (prior.end <= visit.begin) {
        const have = visit.begin - prior.end;
        if (have < need) {
          found.push({ person, reason: "handover_gap", blocking: prior.id,
            interval: { begin: prior.begin, end: prior.end }, handover, travel, need, have });
        }
      } else {
        const have = prior.begin - visit.end;
        if (have < need) {
          found.push({ person, reason: "handover_gap", blocking: prior.id,
            interval: { begin: prior.begin, end: prior.end }, handover, travel, need, have });
        }
      }
    }
    return found.sort((a, b) => order(a.blocking, b.blocking) || order(a.reason, b.reason));
  }

  inspect(policy: Policy, request: Request, slot: Slot): StaffResult | null {
    const post = request.assist;
    if (!post) return null;
    const district = slot.room.district;
    const visit: Interval = {
      begin: slot.begin - policy.duty.doorBuffer,
      end: slot.end + policy.duty.doorBuffer,
    };
    const scoped = this.duties.get(key(post, district)) ?? [];
    const covering = scoped.filter(row => contains(row, visit));
    const blocked = new Map<string, StaffConflict[]>();
    for (const row of covering) {
      const found = this.conflicts(policy, row.person, post, district, visit);
      if (found.length) blocked.set(row.person, found);
    }
    const viable = covering.filter(row => !blocked.has(row.person)).sort(dutyOrder);
    const listed = (covering.length ? covering : scoped).slice().sort(dutyOrder);
    const candidates = listed.map(row => this.evidence(row));
    const selected = viable.length ? this.evidence(viable[0]) : undefined;
    const reason: StaffResult["reason"] = selected ? "covered" : !scoped.length ? "missing" : "window";
    const conflicts = [...blocked.values()].flat().sort((a, b) =>
      order(a.person, b.person) || order(a.blocking, b.blocking));
    return {
      post, district, visit, reason, candidates,
      ...(selected ? { selected } : {}),
      ...(conflicts.length ? { conflicts } : {}),
    };
  }

  commit(request: Request, slot: Slot, staff: StaffResult, policy: Policy) {
    if (!request.assist || !staff.selected) throw new Error("staff commitment without a qualified person");
    const person = staff.selected.person;
    const visit: DutyVisit = {
      id: request.id,
      post: staff.post,
      district: staff.district,
      begin: slot.begin - policy.duty.doorBuffer,
      end: slot.end + policy.duty.doorBuffer,
    };
    const current = this.visits.get(person) ?? [];
    current.push(visit);
    this.visits.set(person, current);
  }

  usage() {
    return [...this.visits].sort(([a], [b]) => order(a, b))
      .map(([person, rows]) => ({ person, count: rows.length }));
  }
}
