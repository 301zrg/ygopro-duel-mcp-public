// Values from mycard/ygopro ocgcore/common.h at 5e63f18.
export const MSG = {
  RETRY: 1, HINT: 2, WAITING: 3, START: 4, WIN: 5, UPDATE_DATA: 6, UPDATE_CARD: 7,
  SELECT_BATTLECMD: 10, SELECT_IDLECMD: 11, SELECT_EFFECTYN: 12, SELECT_YESNO: 13, SELECT_OPTION: 14,
  SELECT_CARD: 15, SELECT_CHAIN: 16, SELECT_PLACE: 18, SELECT_POSITION: 19, SELECT_TRIBUTE: 20,
  SELECT_COUNTER: 22, SELECT_SUM: 23, SELECT_DISFIELD: 24, SORT_CARD: 25, SELECT_UNSELECT_CARD: 26,
  CONFIRM_DECKTOP: 30, CONFIRM_CARDS: 31, SHUFFLE_DECK: 32, SHUFFLE_HAND: 33, REFRESH_DECK: 34,
  SWAP_GRAVE_DECK: 35, SHUFFLE_SET_CARD: 36, REVERSE_DECK: 37, DECK_TOP: 38, SHUFFLE_EXTRA: 39,
  NEW_TURN: 40, NEW_PHASE: 41, CONFIRM_EXTRATOP: 42,
  MOVE: 50, POS_CHANGE: 53, SET: 54, SWAP: 55, FIELD_DISABLED: 56,
  SUMMONING: 60, SUMMONED: 61, SPSUMMONING: 62, SPSUMMONED: 63, FLIPSUMMONING: 64, FLIPSUMMONED: 65,
  CHAINING: 70, CHAINED: 71, CHAIN_SOLVING: 72, CHAIN_SOLVED: 73, CHAIN_END: 74, CHAIN_NEGATED: 75, CHAIN_DISABLED: 76,
  CARD_SELECTED: 80, RANDOM_SELECTED: 81, BECOME_TARGET: 83,
  DRAW: 90, DAMAGE: 91, RECOVER: 92, EQUIP: 93, LPUPDATE: 94, UNEQUIP: 95, CARD_TARGET: 96, CANCEL_TARGET: 97,
  PAY_LPCOST: 100, ADD_COUNTER: 101, REMOVE_COUNTER: 102,
  ATTACK: 110, BATTLE: 111, ATTACK_DISABLED: 112, DAMAGE_STEP_START: 113, DAMAGE_STEP_END: 114,
  MISSED_EFFECT: 120, TOSS_COIN: 130, TOSS_DICE: 131, ROCK_PAPER_SCISSORS: 132, HAND_RES: 133,
  ANNOUNCE_RACE: 140, ANNOUNCE_ATTRIB: 141, ANNOUNCE_CARD: 142, ANNOUNCE_NUMBER: 143,
  CARD_HINT: 160, TAG_SWAP: 161, RELOAD_FIELD: 162, AI_NAME: 163, SHOW_HINT: 164, PLAYER_HINT: 165,
  MATCH_KILL: 170, CUSTOM_MSG: 180,
} as const;

export const LOCATION = { DECK: 1, HAND: 2, MZONE: 4, SZONE: 8, GRAVE: 0x10, REMOVED: 0x20, EXTRA: 0x40, OVERLAY: 0x80 } as const;
export const POS = { FACEUP_ATTACK: 1, FACEDOWN_ATTACK: 2, FACEUP_DEFENSE: 4, FACEDOWN_DEFENSE: 8, FACEUP: 5, FACEDOWN: 0xa } as const;

export const QUERY = {
  CODE: 0x1, POSITION: 0x2, ALIAS: 0x4, TYPE: 0x8, LEVEL: 0x10, RANK: 0x20, ATTRIBUTE: 0x40, RACE: 0x80,
  ATTACK: 0x100, DEFENSE: 0x200, BASE_ATTACK: 0x400, BASE_DEFENSE: 0x800, REASON: 0x1000, REASON_CARD: 0x2000,
  EQUIP_CARD: 0x4000, TARGET_CARD: 0x8000, OVERLAY_CARD: 0x10000, COUNTERS: 0x20000, OWNER: 0x40000,
  STATUS: 0x80000, LSCALE: 0x200000, RSCALE: 0x400000, LINK: 0x800000,
} as const;

export const HINT = { EVENT: 1, MESSAGE: 2, SELECTMSG: 3, OPSELECTED: 4, EFFECT: 5, RACE: 6, ATTRIB: 7, CODE: 8, NUMBER: 9, CARD: 10, ZONE: 11 } as const;

export const TYPE = {
  MONSTER: 0x1, SPELL: 0x2, TRAP: 0x4, NORMAL: 0x10, EFFECT: 0x20, FUSION: 0x40, RITUAL: 0x80, TRAPMONSTER: 0x100,
  SPIRIT: 0x200, UNION: 0x400, DUAL: 0x800, TUNER: 0x1000, SYNCHRO: 0x2000, TOKEN: 0x4000, QUICKPLAY: 0x10000,
  CONTINUOUS: 0x20000, EQUIP: 0x40000, FIELD: 0x80000, COUNTER: 0x100000, FLIP: 0x200000, TOON: 0x400000,
  XYZ: 0x800000, PENDULUM: 0x1000000, SPSUMMON: 0x2000000, LINK: 0x4000000,
} as const;

export const TYPE_NAMES: [number, string][] = Object.entries(TYPE).map(([k, v]) => [v, k.toLowerCase()]);

export const ATTRIBUTES = ["EARTH", "WATER", "FIRE", "WIND", "LIGHT", "DARK", "DIVINE"];
export const RACES = ["Warrior", "Spellcaster", "Fairy", "Fiend", "Zombie", "Machine", "Aqua", "Pyro", "Rock",
  "Winged Beast", "Plant", "Insect", "Thunder", "Dragon", "Beast", "Beast-Warrior", "Dinosaur", "Fish",
  "Sea Serpent", "Reptile", "Psychic", "Divine-Beast", "Creator God", "Wyrm", "Cyberse", "Illusion"];

export const LOCATION_NAMES: Record<number, string> = {
  1: "deck", 2: "hand", 4: "mzone", 8: "szone", 0x10: "grave", 0x20: "banished", 0x40: "extra", 0x80: "overlay",
};

export function positionName(pos: number): string | undefined {
  if (pos & POS.FACEUP_ATTACK) return "faceup_attack";
  if (pos & POS.FACEDOWN_ATTACK) return "facedown_attack";
  if (pos & POS.FACEUP_DEFENSE) return "faceup_defense";
  if (pos & POS.FACEDOWN_DEFENSE) return "facedown_defense";
  return undefined;
}

export function flagNames(value: number, names: string[]): string[] {
  return names.filter((_, i) => value & (1 << i));
}

export const PHASES: Record<number, string> = {
  1: "draw", 2: "standby", 4: "main_1", 8: "battle_start", 0x10: "battle_step", 0x20: "damage",
  0x40: "damage_calculation", 0x80: "battle", 0x100: "main_2", 0x200: "end",
};
