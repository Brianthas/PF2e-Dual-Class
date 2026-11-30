import assert from "node:assert/strict";
import { test } from "node:test";
import { tallyTrainedSkills } from "../scripts/skills.mjs";

// Exercise the real counter with a small stand-in for PF2e's document and rule interfaces.
const skills = ["acrobatics", "athletics", "diplomacy", "intimidation", "medicine", "nature", "stealth", "survival"];
const grantedRank = (skill, predicate, data = {}) => ({
  key: "ActiveEffectLike", mode: "upgrade", path: `system.skills.${skill}.rank`, value: 1,
  ...(predicate === undefined ? {} : { predicate }), ...data
});

class FakeRule {
  constructor(source, { parent }) {
    Object.assign(this, source);
    this.item = parent;
  }

  test(rollOptions = this.item.actor.getRollOptions()) {
    const options = new Set([...rollOptions, ...this.item.getRollOptions("parent")]);
    return !this.ignored && (this.predicate ?? []).every((statement) =>
      typeof statement === "string" ? options.has(statement) : !options.has(statement.not));
  }
}

const itemWithRules = (name, rules, { raw = false, parentOptions = [], ...data } = {}) => {
  const item = { name, system: { rules }, getRollOptions: () => parentOptions, ...data };
  if (!raw) item.rules = rules.map((rule) => new FakeRule(rule, { parent: item }));
  return item;
};

const classItem = (name, additional, value) => ({
  id: name, name, type: "class", system: { trainedSkills: { additional, value }, skillIncreaseLevels: { value: [3, 5] } }
});

function makeActor({ rollOptions = [], optionsByDomain = {}, items = [], level = 1, ranks } = {}) {
  const kineticist = classItem("Kineticist", 3, ["nature"]);
  const sorcerer = classItem("Sorcerer", 2, []);
  const classes = [kineticist, sorcerer];
  const background = { name: "Field Medic", system: { trainedSkills: { value: ["medicine"] } } };
  const actor = {
    type: "character", class: kineticist, background, level,
    items: Object.assign([...classes, background, ...items], { get: (id) => classes.find((item) => item.id === id) }),
    itemTypes: { class: classes, feat: [] },
    getFlag: () => [sorcerer.id],
    getRollOptions: (domains = []) => [...rollOptions, ...domains.flatMap((domain) => optionsByDomain[domain] ?? [])],
    system: {
      abilities: { int: { mod: 0 } },
      skills: { ...Object.fromEntries(skills.map((skill) => [skill, { rank: ranks?.[skill] ?? +(skill !== "survival") }])),
        "warfare-lore": { lore: true, rank: 1, label: "Warfare Lore" } }
    }
  };
  for (const item of actor.items) item.actor = actor;
  return actor;
}

const env = globalThis;
env.CONFIG = { PF2E: { skills: Object.fromEntries(skills.map((slug) => [slug, {}])) } };
env.game = {
  settings: { get: () => true },
  pf2e: { RuleElements: { get all() { return { ActiveEffectLike: FakeRule }; } } }
};
env.foundry = { utils: { deepClone: (value) => JSON.parse(JSON.stringify(value)) } };

// The two Phoenix trainings are themselves conditional in PF2e; owning the bloodline normally
// satisfies the predicate, and duplicating the Kineticist's Nature is worth a redirected pick.
const phoenix = (parentOptions) => itemWithRules("Phoenix", ["diplomacy", "nature"].map((skill) =>
  grantedRank(skill, [{ not: "parent:granter:slug:crossblooded-evolution" }]),
), { parentOptions });

for (const [name, rollOptions, junctionSkills] of [
  ["no skill junctions", [], []],
  ["Wood only", ["junction:wood:skill"], ["survival"]],
  ["Water only", ["junction:water:skill"], ["athletics"]],
  ["Wood and Water", ["junction:wood:skill", "junction:water:skill"], ["athletics", "survival"]],
  ["non-skill junctions only", ["junction:wood:critical", "junction:water:aura"], []]
]) {
  for (const raw of [false, true]) {
    test(`${raw ? "stored" : "prepared"} gates: ${name}`, () => {
      const items = [phoenix(),
        itemWithRules("Wood Gate", [grantedRank("survival", ["junction:wood:skill"])], { raw }),
        itemWithRules("Water Gate", [grantedRank("athletics", ["junction:water:skill"])], { raw })];
      const tally = tallyTrainedSkills(makeActor({ items, rollOptions }));
      const budget = 7 + junctionSkills.length;
      assert.deepEqual({ spent: tally.spent, budget: tally.budget, unspent: tally.unspent },
        { spent: 7, budget, unspent: budget - 7 });
      assert.deepEqual(tally.granted.map((grant) => grant.skill),
        ["diplomacy", "medicine", "nature", ...junctionSkills].sort());
      assert.equal(tally.redirected, 1);
      assert.equal(tally.free, 3);
      assert.equal(tally.increases, 0);
      assert.equal(tally.lores.length, 1);
      assert.equal(tally.loreSpent, 0);
    });
  }
}

test("parent item options can deactivate a conditional bloodline grant", () => {
  const actor = makeActor({ items: [phoenix(["parent:granter:slug:crossblooded-evolution"])] });
  const tally = tallyTrainedSkills(actor);
  assert.deepEqual(tally.granted.map((grant) => grant.skill), ["medicine", "nature"]);
  assert.equal(tally.redirected, 0);
});

test("honors prepared ignored state, stored ignored state, and suppressed items", () => {
  const ignored = itemWithRules("Ignored during preparation", [grantedRank("stealth")]);
  ignored.rules[0].ignored = true;
  const items = [phoenix(), ignored,
    itemWithRules("Ignored in source", [grantedRank("survival", undefined, { ignored: true })], { raw: true }),
    itemWithRules("Suppressed feat", [grantedRank("acrobatics")], { rules: [], suppressed: true })];
  const tally = tallyTrainedSkills(makeActor({ items }));
  assert.equal(tally.budget, 7);
});

test("uses ActiveEffectLike's extra roll-option domains in both paths", () => {
  const rule = grantedRank("survival", ["from-skill-domain"], { testDomains: ["skill-check"] });
  for (const raw of [false, true]) {
    const actor = makeActor({ items: [phoenix(), itemWithRules("Domain grant", [rule], { raw })] });
    assert.equal(tallyTrainedSkills(actor).budget, 7);
    const withOption = makeActor({ items: [phoenix(), itemWithRules("Domain grant", [rule], { raw })],
      optionsByDomain: { "skill-check": ["from-skill-domain"] } });
    assert.equal(tallyTrainedSkills(withOption).budget, 8);
  }
});

test("keeps unconditional grants, scaling and both forms of ChoiceSet path", () => {
  const scaling = itemWithRules("Skilled Human", [grantedRank("{item|flags.system.rulesSelections.skill}", undefined,
    { value: "ternary(gte(@actor.level,5),2,1)" })], { flags: { pf2e: { rulesSelections: { skill: "survival" } } } });
  scaling.rules[0].resolveValue = function (value) {
    assert.equal(value, "ternary(gte(@actor.level,5),2,1)");
    return this.item.actor.level >= 5 ? 2 : 1;
  };
  const choice = itemWithRules("Rogue Dedication", [grantedRank("stealth", undefined,
    { path: "{item|flags.system.rulesSelections.rogueDedication}" })],
  { flags: { pf2e: { rulesSelections: { rogueDedication: "system.skills.stealth.rank" } } } });
  const plain = itemWithRules("Unconditional", [grantedRank("acrobatics", [])], { raw: true });
  const actor = makeActor({ items: [phoenix(), scaling, choice, plain], level: 5 });
  const tally = tallyTrainedSkills(actor);
  assert.equal(tally.budget, 13);
  assert.equal(tally.redirected, 1);
  assert.equal(tally.granted.find((grant) => grant.skill === "survival")?.points, 2);
  assert.equal(tally.granted.find((grant) => grant.skill === "stealth")?.points, 1);
  assert.equal(tally.granted.find((grant) => grant.skill === "acrobatics")?.points, 1);
});

test("without a native rule constructor, stored conditional grants are not assumed to apply", (context) => {
  context.mock.method(env.game.pf2e.RuleElements, "all", () => ({}), { getter: true });
  const raw = itemWithRules("Stored rules", [grantedRank("acrobatics"), grantedRank("survival", ["enabled"])], { raw: true });
  const tally = tallyTrainedSkills(makeActor({ items: [phoenix(), raw], rollOptions: ["enabled"] }));
  assert.equal(tally.budget, 8);
  assert.equal(tally.granted.some((grant) => grant.skill === "survival"), false);
});
