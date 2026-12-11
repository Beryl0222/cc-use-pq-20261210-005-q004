import type { Origin } from "../exchange/delivery.js";
import { contains, type Policy, type Staffing } from "../rights/catalogue.js";
import { order } from "../rights/check.js";
import { reference, type Duty } from "../rights/filings.js";
import type { Registry } from "../rights/register.js";
import type { Request, Slot } from "./requests.js";

export interface DutyEvidence {
  person: string;
  reference: string;
  version: number;
  begin: number;
  end: number;
  origin: Origin;
}

export interface Blockage {
  person: string;
  request: string;
  room: string;
  begin: number;
  end: number;
  gap: number;
  required: number;
  reason: "overlap" | "travel" | "handover";
}

export interface StaffCandidate {
  person: string;
  reason: "covered" | "window" | "busy";
  duties: DutyEvidence[];
  blockage?: Blockage;
}

export interface StaffResult {
  post: string;
  reason: "covered" | "no_post" | "no_duty" | "window" | "busy";
  candidates: StaffCandidate[];
  selected?: DutyEvidence;
}

interface Assignment {
  person: string;
  post: string;
  request: string;
  room: string;
  district: string;
  begin: number;
  end: number;
  evidence: DutyEvidence;
}

function dutyEvidence(row: Duty): DutyEvidence {
  return {
    person: row.person,
    reference: reference(row),
    version: row.version,
    begin: row.begin,
    end: row.end,
    origin: row.origin,
  };
}

function dutyOrder(a: Duty, b: Duty) {
  return a.end - b.end || b.begin - a.begin || order(reference(a), reference(b)) || a.origin.start - b.origin.start;
}

function travelKey(from: string, to: string) {
  return [from, to].sort(order).join("/");
}

export class StaffingDesk {
  private readonly byPost = new Map<string, Duty[]>();
  private readonly posts: Map<string, Staffing["posts"][number]>;
  private readonly travel = new Map<string, number>();
  private readonly assignments = new Map<string, Assignment[]>();

  constructor(policy: Policy, registry: Registry) {
    this.posts = new Map((policy.staffing?.posts ?? []).map(post => [post.id, post]));
    for (const duty of registry.duties) {
      const list = this.byPost.get(duty.post) ?? [];
      list.push(duty);
      this.byPost.set(duty.post, list);
    }
    for (const leg of policy.staffing?.travel ?? []) {
      this.travel.set(travelKey(leg.from, leg.to), leg.minutes);
    }
  }

  postForTrack(track: string) {
    return [...this.posts.values()].find(post => post.track === track);
  }

  private travelMinutes(from: string, to: string) {
    if (from === to) return 0;
    const minutes = this.travel.get(travelKey(from, to));
    return minutes === undefined ? null : minutes;
  }

  /**
   * A person is reachable only when every earlier committed screening leaves
   * enough slack for the closing handover, district travel and the opening
   * handover of the next screening.
   */
  private blockage(person: string, post: string, slot: Slot, handover: number): Blockage | null {
    for (const assigned of this.assignments.get(person) ?? []) {
      if (assigned.post !== post) continue;
      const gap = slot.begin - assigned.end;
      if (gap < 0) {
        return { person, request: assigned.request, room: assigned.room, begin: assigned.begin,
          end: assigned.end, gap, required: 0, reason: "overlap" };
      }
      const route = this.travelMinutes(assigned.district, slot.room.district);
      if (route === null) {
        return { person, request: assigned.request, room: assigned.room, begin: assigned.begin,
          end: assigned.end, gap, required: -1, reason: "travel" };
      }
      const required = handover * 2 + route;
      if (gap < required) {
        return { person, request: assigned.request, room: assigned.room, begin: assigned.begin,
          end: assigned.end, gap, required, reason: route > 0 ? "travel" : "handover" };
      }
    }
    return null;
  }

  inspect(request: Request, slot: Slot): StaffResult {
    const post = this.postForTrack(request.track);
    if (!post) return { post: "", reason: "no_post", candidates: [] };
    const duties = (this.byPost.get(post.id) ?? []).slice().sort(dutyOrder);
    if (!duties.length) return { post: post.id, reason: "no_duty", candidates: [] };
    const people = new Map<string, Duty[]>();
    for (const duty of duties) {
      if (duty.district !== slot.room.district) continue;
      const list = people.get(duty.person) ?? [];
      list.push(duty);
      people.set(duty.person, list);
    }
    const candidates: StaffCandidate[] = [];
    for (const [person, rows] of [...people].sort(([a], [b]) => order(a, b))) {
      const evidence = rows.map(dutyEvidence);
      const blocked = this.blockage(person, post.id, slot, post.handover);
      if (blocked) {
        candidates.push({ person, reason: "busy", duties: evidence, blockage: blocked });
        continue;
      }
      const covering = rows.filter(row => contains(row, slot));
      candidates.push({
        person,
        reason: covering.length ? "covered" : "window",
        duties: covering.length ? covering.map(dutyEvidence) : evidence,
      });
    }
    if (!candidates.length) return { post: post.id, reason: "no_duty", candidates: [] };
    const chosen = candidates.find(row => row.reason === "covered");
    const reason: StaffResult["reason"] = chosen ? "covered" :
      candidates.some(row => row.reason === "window") ? "window" : "busy";
    return { post: post.id, reason, candidates, ...(chosen ? { selected: chosen.duties[0] } : {}) };
  }

  commit(result: StaffResult, request: Request, slot: Slot) {
    if (result.reason !== "covered" || !result.selected) {
      throw new Error("staffing commitment without a reachable interpreter");
    }
    const post = this.posts.get(result.post)!;
    const person = result.selected.person;
    const list = this.assignments.get(person) ?? [];
    list.push({
      person,
      post: post.id,
      request: request.id,
      room: slot.room.id,
      district: slot.room.district,
      begin: slot.begin,
      end: slot.end,
      evidence: result.selected,
    });
    list.sort((a, b) => a.begin - b.begin || order(a.request, b.request));
    this.assignments.set(person, list);
  }
}
