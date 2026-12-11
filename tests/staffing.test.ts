import assert from "node:assert/strict";
import { test } from "node:test";
import { readChunks, type Source } from "../src/exchange/delivery.js";
import { findEdition, readPolicy } from "../src/rights/catalogue.js";
import { replay, type Registry } from "../src/rights/register.js";
import { allocate } from "../src/screening/allocate.js";
import { readProgramme } from "../src/screening/requests.js";
import { StaffingDesk } from "../src/screening/staffing.js";
import { delivery, grant, policy, request, choice } from "./fixtures.js";

const staffingPolicy = {
  ...policy,
  rooms: [
    ...policy.rooms,
    { id: "RiverAnnex", district: "River", capacity: 40, tracks: ["caption", "main"] },
  ],
  staffing: {
    posts: [
      { id: "Captioner", track: "caption", handover: 5 },
      { id: "Scribe", track: "main", handover: 2 },
    ],
    travel: [{ from: "River", to: "East", minutes: 20 }],
  },
};

const catalogue = readPolicy(staffingPolicy);
const source = (name: string, ...bytes: Buffer[]): Source => readChunks(name, bytes);
const north = (id: string, received: number, rows: string[][]) =>
  delivery("NorthStudio", id, received, rows);
const city = (id: string, received: number, rows: string[][]) =>
  delivery("CityUnit", id, received, rows);

const northCaption = (key = "NorthCaption", opts: { district?: string; begin?: number; end?: number } = {}) =>
  grant(key, 1, { track: "caption", district: opts.district ?? "River",
    begin: opts.begin ?? 60, end: opts.end ?? 400, count: 20 });
const cityCaption = (key = "CityCaption", opts: { district?: string; begin?: number; end?: number } = {}) =>
  grant(key, 1, { track: "caption", district: opts.district ?? "River",
    begin: opts.begin ?? 60, end: opts.end ?? 400, count: 20 });

const duty = (key = "AdaDuty", opts: { key?: string; person?: string; post?: string; district?: string;
  begin?: number; end?: number; note?: string; version?: number } = {}) =>
  ["DUTY", opts.key ?? key, String(opts.version ?? 1), opts.person ?? "Ada", opts.post ?? "Captioner",
    opts.district ?? "River", String(opts.begin ?? 60), String(opts.end ?? 400),
    opts.note ?? "听障辅助值班"];

const cancelDuty = (key: string, version: number, reason = "译者请假") =>
  [["CANCEL", key, String(version), "duty", reason]];

const captionRequest = (id: string, start: number, room = "Gallery", extra: Record<string, unknown> = {}) =>
  request(id, { film: "Reeds", edition: "Full", track: "caption", use: "public", seats: 10,
    received: 50, priority: 3, earliest: 40, latest: 420, ...extra,
    choices: [choice(id + "Choice", start, room)] });

/** Both holders' caption grants plus the given NorthStudio duty rows, one delivery each. */
function registryWith(duties: string[][], opts: {
  districts?: string[]; cutoff?: number; extraNorth?: string[][]; extraCity?: string[][];
} = {}): Registry {
  const districts = opts.districts ?? ["River"];
  const northRows = [
    ...districts.map((district, index) => northCaption("North" + district, { district,
      ...(index ? { begin: 60, end: 400 } : {}) })),
    ...duties, ...(opts.extraNorth ?? []),
  ];
  const cityRows = [
    ...districts.map((district, index) => cityCaption("City" + district, { district,
      ...(index ? { begin: 60, end: 400 } : {}) })),
    ...(opts.extraCity ?? []),
  ];
  return replay(catalogue, [source("Intake",
    north("NorthRoster", 45, northRows), city("CityRoster", 46, cityRows))], opts.cutoff ?? 200);
}

function run(requests: ReturnType<typeof captionRequest>[], registry: Registry, cutoff = 200) {
  const programme = readProgramme({ requests, bookings: [] }, catalogue);
  return allocate(catalogue, programme, registry, cutoff);
}

test("a single interpreter cannot be committed to two overlapping assisted screenings", () => {
  const scope = registryWith([duty("AdaDuty")]);
  const answers = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 110, "RiverAnnex", { priority: 1 }),
  ], scope);
  const [a, b] = answers.decisions;
  assert.equal(a.outcome, "allocated");
  assert.equal(a.attempts[0].staff?.reason, "covered");
  assert.equal(a.attempts[0].staff?.selected?.person, "Ada");
  assert.equal(b.outcome, "refused");
  assert.equal(b.attempts[0].code, "staff_busy");
  const blockage = b.attempts[0].staff?.candidates[0].blockage;
  assert.equal(blockage?.reason, "overlap");
  assert.equal(blockage?.request, "A");
  assert.equal(blockage?.person, "Ada");
});

test("two interpreters in the district let both assisted screenings proceed", () => {
  const scope = registryWith([duty("AdaDuty", { person: "Ada" }), duty("BoDuty", { key: "BoDuty", person: "Bo" })]);
  const answers = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 110, "RiverAnnex", { priority: 1 }),
  ], scope);
  assert.deepEqual(answers.decisions.map(row => row.outcome), ["allocated", "allocated"]);
  const people = answers.decisions.flatMap(row => row.attempts[0].staff?.selected?.person ?? []);
  assert.deepEqual(people.sort(), ["Ada", "Bo"]);
});

test("back-to-back duties in one district need both handover margins inside the gap", () => {
  // Runtime 30, handover 5 -> required gap 10 within one district.
  const scope = registryWith([duty("AdaDuty")]);
  const tight = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 139, "Gallery", { priority: 1 }),
  ], scope);
  assert.equal(tight.decisions[1].attempts[0].code, "staff_busy");
  const blocked = tight.decisions[1].attempts[0].staff?.candidates[0].blockage;
  assert.equal(blocked?.reason, "handover");
  assert.equal(blocked?.gap, 9);
  assert.equal(blocked?.required, 10);
  const okay = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 140, "Gallery", { priority: 1 }),
  ], registryWith([duty("AdaDuty")]));
  assert.deepEqual(okay.decisions.map(row => row.outcome), ["allocated", "allocated"]);
});

test("changing districts adds travel time on top of the handover margins", () => {
  // Gallery is River, EastHall is East. Required gap = 5 + 20 + 5 = 30.
  const scope = registryWith(
    [duty("AdaRiver", { district: "River" }), duty("AdaEast", { key: "AdaEast", district: "East" })],
    { districts: ["River", "East"] });
  const answers = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 159, "EastHall", { priority: 1 }),
  ], scope);
  assert.equal(answers.decisions[0].outcome, "allocated");
  assert.equal(answers.decisions[1].attempts[0].code, "staff_busy");
  const blocked = answers.decisions[1].attempts[0].staff?.candidates[0].blockage;
  assert.equal(blocked?.reason, "travel");
  assert.equal(blocked?.gap, 29);
  assert.equal(blocked?.required, 30);
  const later = run([
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 160, "EastHall", { priority: 1 }),
  ], registryWith(
    [duty("AdaRiver", { district: "River" }), duty("AdaEast", { key: "AdaEast", district: "East" })],
    { districts: ["River", "East"] }));
  assert.deepEqual(later.decisions.map(row => row.outcome), ["allocated", "allocated"]);
});

test("a district with no registered travel link cannot be reached between duties", () => {
  const localPolicy = readPolicy({
    ...staffingPolicy,
    rooms: [
      ...staffingPolicy.rooms,
      { id: "NorthHall", district: "North", capacity: 40, tracks: ["caption", "main"] },
    ],
  });
  const deliveries = [source("Intake",
    north("NorthRoster", 45, [
      northCaption("NorthRiver", { district: "River" }),
      northCaption("NorthNorth", { district: "North" }),
      duty("AdaRiver", { district: "River" }),
      duty("AdaNorth", { key: "AdaNorth", district: "North" }),
    ]),
    city("CityRoster", 46, [
      cityCaption("CityRiver", { district: "River" }),
      cityCaption("CityNorth", { district: "North" }),
    ]))];
  const scope = replay(localPolicy, deliveries, 200);
  const programme = readProgramme({ requests: [
    captionRequest("A", 100, "Gallery", { priority: 4 }),
    captionRequest("B", 200, "NorthHall", { priority: 1 }),
  ], bookings: [] }, localPolicy);
  const answers = allocate(localPolicy, programme, scope, 200);
  assert.equal(answers.decisions[1].attempts[0].code, "staff_busy");
  assert.equal(answers.decisions[1].attempts[0].staff?.candidates[0].blockage?.reason, "travel");
});

test("duty windows that do not cover the screening explain the window miss", () => {
  const scope = registryWith([duty("AdaShort", { person: "Ada", begin: 60, end: 115 })]);
  const answers = run([captionRequest("A", 120, "Gallery")], scope);
  assert.equal(answers.decisions[0].attempts[0].code, "staff_window");
  const candidate = answers.decisions[0].attempts[0].staff?.candidates[0];
  assert.equal(candidate?.reason, "window");
  assert.equal(candidate?.duties[0].reference, "NorthStudio/duty/AdaShort");
});

test("no duty for the post and no staffing desk produce distinct outcomes", () => {
  const scope = registryWith([]);
  const missing = run([captionRequest("A", 100, "Gallery")], scope);
  assert.equal(missing.decisions[0].attempts[0].code, "staff_unavailable");
  assert.equal(missing.decisions[0].attempts[0].staff?.reason, "no_duty");
  const plain = readPolicy(policy);
  const plainScope = replay(plain, [source("Intake",
    north("Grants", 45, [grant("NorthCaption", 1, { track: "caption", begin: 60, end: 400, count: 20 })]),
    city("CityGrants", 46, [grant("CityCaption", 1, { track: "caption", begin: 60, end: 400, count: 20 })]))], 200);
  const programme = readProgramme({ requests: [captionRequest("A", 100, "Gallery")], bookings: [] }, plain);
  const answers = allocate(plain, programme, plainScope, 200);
  assert.equal(answers.decisions[0].outcome, "allocated");
  assert.equal(answers.decisions[0].attempts[0].staff?.reason, "no_post");
});

test("a duty filed before the staffing desk exists is refused and never blocks anyone", () => {
  const plain = readPolicy(policy);
  const scope = replay(plain, [source("Intake", north("Duties", 45, [duty("AdaDuty")]))], 200);
  assert.equal(scope.decisions[0].outcome, "refused");
  assert.match(scope.decisions[0].detail ?? "", /staffing desk/);
  assert.deepEqual(scope.duties, []);
});

test("duty revisions, cancellations and gaps follow the same registry rules as grants", () => {
  const files = [source("Intake",
    north("RosterOriginal", 40, [duty("AdaDuty", { begin: 60, end: 300 })]),
    north("RosterGap", 50, [duty("AdaDuty", { version: 3, begin: 60, end: 350 })]),
    north("RosterRevision", 52, [duty("AdaDuty", { version: 2, begin: 60, end: 320 })]),
    north("RosterCancel", 54, cancelDuty("AdaDuty", 3)),
    north("RosterRenew", 56, [duty("AdaDuty", { version: 4, begin: 60, end: 380 })]),
  )];
  const early = replay(catalogue, files, 51);
  assert.deepEqual(early.decisions.map(row => row.outcome), ["applied", "gap"]);
  assert.equal(early.duties[0].end, 300);
  const settled = replay(catalogue, files, 60);
  // The cancel targets the live duty by key even though its label names revision 3;
  // the renewed duty then becomes the sole live record.
  assert.deepEqual(settled.decisions.map(row => row.outcome),
    ["applied", "gap", "revised", "cancelled", "revised"]);
  assert.equal(settled.duties[0].end, 380);
  assert.equal(settled.decisions[4].prior?.delivery, "RosterCancel");
  const orphan = replay(catalogue, [source("Intake",
    north("OnlyCancel", 40, cancelDuty("NeverFiled", 1)))], 60);
  assert.deepEqual(orphan.decisions.map(row => row.outcome), ["missing_target"]);
});

test("an incomplete replacement delivery cannot remove the previously valid duty", () => {
  const valid = north("Roster", 40, [duty("AdaDuty")]);
  const broken = Buffer.from(
    north("Roster", 70, [duty("AdaDuty", { version: 2, end: 500 })]).toString()
      .replace("CLOSE,1", "CLOSE,9"));
  const scope = replay(catalogue, [source("Intake", valid, broken)], 200);
  assert.equal(scope.duties.length, 1);
  assert.equal(scope.duties[0].version, 1);
  const notes = scope.sources.filter(row => row.delivery === "Roster").map(row => row.status).sort();
  // The malformed copy never joins the registry, so the version-1 duty stays live.
  assert.deepEqual(notes, ["received", "unclosed"]);
});

test("quoted multiline notes survive the duty handover unchanged", () => {
  const scope = replay(catalogue,
    [source("Intake", north("Roster", 40, [duty("AdaDuty", { note: '第一行 "交接"\r\n第二行' })]))], 200);
  assert.equal(scope.duties[0].note, '第一行 "交接"\r\n第二行'.normalize("NFC"));
  assert.equal(scope.duties[0].origin.sha.length, 64);
});

test("a later qualified candidate restores a screening once the first person is withdrawn", () => {
  const deliveries = [source("Intake",
    north("RosterOriginal", 40, [
      northCaption("NorthCaption"),
      duty("AdaDuty", { person: "Ada" }),
    ]),
    north("RosterCancel", 55, cancelDuty("AdaDuty", 2, "Ada unavailable")),
    north("RosterBo", 58, [duty("BoDuty", { key: "BoDuty", person: "Bo" })]),
    city("CityRoster", 46, [cityCaption("CityCaption")]))];
  const programme = readProgramme({ requests: [captionRequest("A", 100, "Gallery")], bookings: [] }, catalogue);
  const early = allocate(catalogue, programme, replay(catalogue, deliveries, 56), 56);
  assert.equal(early.decisions[0].attempts[0].code, "staff_unavailable");
  const restored = allocate(catalogue, programme, replay(catalogue, deliveries, 60), 60);
  assert.equal(restored.decisions[0].outcome, "allocated");
  assert.equal(restored.decisions[0].attempts[0].staff?.selected?.person, "Bo");
});

test("duties outside the cutoff stay invisible to earlier decisions", () => {
  const deliveries = [source("Intake",
    north("Grants", 40, [northCaption("NorthCaption")]),
    city("CityGrants", 46, [cityCaption("CityCaption")]),
    north("Roster", 90, [duty("AdaDuty")]))];
  const programme = readProgramme({ requests: [captionRequest("A", 100, "Gallery")], bookings: [] }, catalogue);
  const early = allocate(catalogue, programme, replay(catalogue, deliveries, 80), 80);
  assert.equal(early.decisions[0].attempts[0].code, "staff_unavailable");
  const later = allocate(catalogue, programme, replay(catalogue, deliveries, 100), 100);
  assert.equal(later.decisions[0].outcome, "allocated");
});

test("a track without a staffing post is unaffected while a posted track still needs a duty", () => {
  const deliveries = [source("Intake",
    north("Grants", 45, [grant("RiverMain", 1, { district: "River", begin: 60, end: 400, count: 20 })]),
    city("CityGrants", 46, [grant("CityMain", 1, { district: "River", begin: 60, end: 400, count: 20 })]))];
  // The main track is served by the Scribe post, but no duty has arrived: blocked for staffing.
  const scope = replay(catalogue, deliveries, 200);
  const programme = readProgramme({ requests: [
    request("Plain", { track: "main", choices: [choice("PlainChoice", 100, "Gallery")] }),
  ], bookings: [] }, catalogue);
  const answers = allocate(catalogue, programme, scope, 200);
  assert.equal(answers.decisions[0].outcome, "refused");
  assert.equal(answers.decisions[0].attempts[0].code, "staff_unavailable");
  // A policy without any staffing desk leaves the same main screening untouched.
  const plain = readPolicy(policy);
  const plainScope = replay(plain, deliveries, 200);
  const plainProgramme = readProgramme({ requests: [
    request("Plain", { track: "main", choices: [choice("PlainChoice", 100, "Gallery")] }),
  ], bookings: [] }, plain);
  const plainAnswers = allocate(plain, plainProgramme, plainScope, 200);
  assert.equal(plainAnswers.decisions[0].outcome, "allocated");
  assert.equal(plainAnswers.decisions[0].attempts[0].staff?.reason, "no_post");
});

test("an unregistered post or district refuses the duty filing", () => {
  const scope = replay(catalogue, [source("Intake",
    north("A", 40, [duty("X", { post: "Ghost" })]),
    north("B", 41, [duty("Y", { district: "South" })]))], 200);
  assert.deepEqual(scope.decisions.map(row => row.detail),
    ["staffing post is unregistered", "district is unregistered"]);
  assert.deepEqual(scope.duties, []);
});

test("the staffing desk exposes deterministic reachability without allocations", () => {
  const scope = registryWith([duty("AdaDuty", { person: "Ada" }), duty("BoDuty", { key: "BoDuty", person: "Bo" })]);
  const desk = new StaffingDesk(catalogue, scope);
  const programme = readProgramme({ requests: [captionRequest("A", 100, "Gallery")], bookings: [] }, catalogue);
  const option = programme.requests[0].choices[0];
  const material = findEdition(catalogue, "Reeds", "Full")!;
  const inspected = desk.inspect(programme.requests[0], {
    ...material,
    room: catalogue.rooms.find(room => room.id === option.room)!,
    begin: option.start, end: option.start + 30,
  });
  assert.equal(inspected.reason, "covered");
  assert.equal(inspected.selected?.person, "Ada");
  assert.deepEqual(inspected.candidates.map(row => row.person), ["Ada", "Bo"]);
});
