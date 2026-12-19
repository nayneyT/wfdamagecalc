#!/usr/bin/env node
/**
 * Sync Void Arsenal catalog JSON files from Warframe Wiki Lua modules
 * (or a local --cache JSON file) and update embedded datasets in index.html.
 *
 * Usage:
 *   node scripts/sync_wiki_catalog.mjs
 *   node scripts/sync_wiki_catalog.mjs --cache path/to/wiki_cache.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const WIKI_API = 'https://wiki.warframe.com/api.php';

const require = createRequire(import.meta.url);
require(path.join(ROOT, 'app.js'));

const {
  lua,
  normalizeOnlineModules,
  mergeOnlineCatalogue,
  ONLINE_MODULES,
} = global.VoidArsenal;

const ALL_MODULES = [...ONLINE_MODULES, 'Module:Warframes/data', 'Module:Ability/data'];

const NON_PLAYER_WARFRAMES = new Set([
  'Stalker',
  "Sevagoth's Shadow",
  'Sirius',
  'Orion',
  'Sirius & Orion',
]);

const wikiImageURL = (file) =>
  'https://wiki.warframe.com/images/' +
  encodeURIComponent(String(file || '').replaceAll(' ', '_'))
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll("'", '%27');

const sanitizeFilename = (file) =>
  String(file || '')
    .replaceAll(' ', '_')
    .replace(/[^a-zA-Z0-9_.-]/g, '');

const wikiFileFromSource = (src) => {
  const prefix = 'https://wiki.warframe.com/w/File:';
  if (!src || !src.startsWith(prefix)) return '';
  try {
    return decodeURIComponent(src.slice(prefix.length));
  } catch {
    return src.slice(prefix.length);
  }
};

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const cleanWikiText = (s) =>
  String(s || '')
    .replace(/<[^>]*>/g, '')
    .replaceAll('\\r\\n', '\n')
    .replaceAll('\\n', '\n')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\{\{(?:D|Faction|Weapon|M|A|Arcane)\|([^|}]+)(?:\|([^}]+))?\}\}/g, (_, a, b) => b || a)
    .replace(/'{2,}/g, '')
    .replace(/\[\[File:[^\]]+\]\]/g, '')
    .trim();

/**
 * Curated weapon-buffing Warframe abilities & passives.
 * Only abilities that directly improve weapon damage, crit chance, crit damage,
 * status chance, status damage, multishot, fire rate, or elemental damage are toggleable.
 */
const WARFRAME_ABILITY_BUFFS = {
  // Ability name -> buff specification
  Sonar: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'weakDamage', value: 4.0, scalesWithStrength: true }],
    notes: 'Marks enemy weakpoints (+400% weakpoint multiplier at 100% Strength, scales with Ability Strength).',
  },
  'Blood Gambit': {
    weaponCategories: ['Primary', 'Secondary', 'Archgun', 'Archgun (Atmosphere)'],
    scalesWithStrength: true,
    effects: [
      {
        stat: 'multishot',
        value: 0.75,
        scalesWithStrength: true,
        cap: 2.0,
        weaponOverride: { Corecracker: { value: 1.5, cap: 4.0 } },
      },
    ],
    notes: '+75% Multishot on weapons (cap +200%) and +150% Multishot on Corecracker (cap +400%), scaled by Ability Strength.',
  },
  'Vex Armor': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 2.75, scalesWithStrength: true }],
    notes: 'Fury buff at max charge: +275% additive base weapon damage, scaled by Ability Strength.',
  },
  'Prismatic Gem': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [
      { stat: 'statusChance', value: 1.0, scalesWithStrength: true },
      { stat: 'statusDuration', value: 1.0, scalesWithStrength: true },
    ],
    notes: '+100% Status Chance and +100% Status Duration within gem aura, scaled by Ability Strength.',
  },
  Crystallize: {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [{ stat: 'flatCrit', value: 3.0, scalesWithStrength: false }],
    notes: 'Hitting crystal weakpoints sets/adds +300% flat Critical Chance.',
  },
  Seek: {
    weaponCategories: ['Primary', 'Secondary', 'Archgun', 'Archgun (Atmosphere)'],
    scalesWithStrength: true,
    effects: [
      { stat: 'weakDamage', value: 0.75, scalesWithStrength: true },
      { stat: 'punchThrough', value: 3.0, scalesWithStrength: false },
    ],
    notes: '+75% Weak Point Damage (scales with Ability Strength) and +3m Punch Through on scanned enemies.',
  },
  Resupply: {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: true,
    effects: [{ stat: 'element:heat', value: 0.5, scalesWithStrength: true }],
    notes: 'Adds +50% elemental damage (modeled as Heat; scales with Ability Strength).',
  },
  'Grave Spirit': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'critDamage', value: 0.35, scalesWithStrength: true }],
    notes: '+35% Critical Damage (doubled to +70% on Doomed enemies), scaled by Ability Strength.',
  },
  'Final Verse': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [
      { stat: 'statusChance', value: 0.5, scalesWithStrength: true },
      { stat: 'statusDamage', value: 0.5, scalesWithStrength: true },
    ],
    notes: 'Pageflight: +50% Status Chance and +50% Status Damage vulnerability, scaled by Ability Strength.',
  },
  Redline: {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [
      { stat: 'fireRate', value: 0.75, scalesWithStrength: false },
      { stat: 'reload', value: 0.5, scalesWithStrength: false },
    ],
    notes: 'At 100% Redline (100% Duration): +75% Fire Rate / Attack Speed and +50% Reload Speed.',
  },
  Nourish: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:viral', value: 0.75, scalesWithStrength: true }],
    notes: '+75% Viral weapon damage, scaled by Ability Strength.',
  },
  'Cathode Grace': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'critChance', value: 0.5, scalesWithStrength: true }],
    notes: '+50% weapon Critical Chance, scaled by Ability Strength.',
  },
  Penance: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [
      { stat: 'fireRate', value: 0.25, scalesWithStrength: true },
      { stat: 'reload', value: 0.35, scalesWithStrength: true },
    ],
    notes: '+25% Fire Rate / Attack Speed and +35% Reload Speed, scaled by Ability Strength.',
  },
  Covenant: {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [{ stat: 'flatCrit', value: 0.5, scalesWithStrength: false }],
    notes: 'Max retaliation buff: +50% flat Critical Chance (+200% on headshots).',
  },
  Plunder: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:corrosive', value: 1.5, scalesWithStrength: true }],
    notes: 'At max Plunder stacks: +150% Corrosive weapon damage, scaled by Ability Strength.',
  },
  'Symphony of Mercy': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 1.0, scalesWithStrength: true }],
    notes: 'Deathbringer song: +100% additive weapon damage, scaled by Ability Strength.',
  },
  'Wrathful Advance': {
    weaponCategories: ['Melee'],
    scalesWithStrength: true,
    effects: [{ stat: 'flatCrit', value: 2.0, scalesWithStrength: true }],
    notes: '+200% flat Melee Critical Chance, scaled by Ability Strength.',
  },
  'Shooting Gallery': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 0.25, scalesWithStrength: true }],
    notes: '+25% additive weapon damage, scaled by Ability Strength.',
  },
  'Hall of Mirrors': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'finalDamageMultiplier', value: 0.4, scalesWithStrength: true }],
    notes: 'Two firing holograms add +40% total weapon damage (20% each), scaled by Ability Strength.',
  },
  Eclipse: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'finalDamageMultiplier', value: 2.0, scalesWithStrength: true }],
    notes: 'Solar Eclipse: +200% multiplicative weapon damage, scaled by Ability Strength.',
  },
  Amp: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 2.0, scalesWithStrength: true }],
    notes: 'Max sound level: +200% additive weapon damage, scaled by Ability Strength.',
  },
  'Silken Stride': {
    weaponCategories: ['Primary', 'Secondary', 'Archgun', 'Archgun (Atmosphere)'],
    scalesWithStrength: true,
    effects: [{ stat: 'element:toxin', value: 0.4, scalesWithStrength: true }],
    notes: 'Imbues ranged weapons with +40% Toxin damage, scaled by Ability Strength.',
  },
  Roar: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'factionDamage', value: 0.5, scalesWithStrength: true }],
    notes: '+50% universal faction damage multiplier (double-dips on damaging status procs), scaled by Ability Strength.',
  },
  'Toxic Lash': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:toxin', value: 0.3, scalesWithStrength: true }],
    notes: '+30% bonus Toxin damage (+60% on Melee), scaled by Ability Strength.',
  },
  Overdrive: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'flatCrit', value: 0.25, scalesWithStrength: true }],
    notes: '+25% flat Critical Chance vulnerability (+50% on Backbeat), scaled by Ability Strength.',
  },
  "Ripper's Wail": {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:heat', value: 0.5, scalesWithStrength: true }],
    notes: 'Adds bonus Heat weapon damage (+50% baseline, scales up with Backbeat casts & Ability Strength).',
  },
  Warcry: {
    weaponCategories: ['Melee'],
    scalesWithStrength: true,
    effects: [{ stat: 'fireRate', value: 0.5, scalesWithStrength: true }],
    notes: '+50% Melee Attack Speed, scaled by Ability Strength.',
  },
  Speed: {
    weaponCategories: ['Melee'],
    scalesWithStrength: true,
    effects: [{ stat: 'fireRate', value: 0.25, scalesWithStrength: true }],
    notes: '+25% Melee Attack Speed, scaled by Ability Strength.',
  },
  'Electric Shield': {
    weaponCategories: ['Primary', 'Secondary', 'Archgun', 'Archgun (Atmosphere)'],
    scalesWithStrength: false,
    effects: [
      { stat: 'element:electricity', value: 0.5, scalesWithStrength: false },
      { stat: 'critDamage', value: 2.0, scalesWithStrength: false },
    ],
    notes: 'Shots fired through Electric Shield gain +50% Electricity damage and +200% Critical Damage.',
  },
  'Shroud of Dynar': {
    weaponCategories: ['Melee'],
    scalesWithStrength: false,
    effects: [
      { stat: 'critDamage', value: 1.0, scalesWithStrength: false },
      { stat: 'flatCrit', value: 1.0, scalesWithStrength: false },
      { stat: 'flatStatus', value: 1.0, scalesWithStrength: false },
    ],
    notes: 'Melee attacks gain +100% Critical Damage, 100% Critical Chance floor, and 100% Status Chance floor.',
  },
  Reservoirs: {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'fireRate', value: 0.2, scalesWithStrength: true }],
    notes: 'Haste Mote: +20% Fire Rate / Attack Speed, scaled by Ability Strength.',
  },
  "Xata's Whisper": {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:void', value: 0.26, scalesWithStrength: true }],
    notes: '+26% bonus Void weapon damage instance, scaled by Ability Strength.',
  },
};

const WARFRAME_AUGMENT_BUFFS = {
  'Smoke Shadow': {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [{ stat: 'flatCrit', value: 1.5, scalesWithStrength: false }],
    notes: '+150% flat Critical Chance while invisible.',
  },
  'Elusive Retribution': {
    weaponCategories: ['Melee'],
    scalesWithStrength: false,
    effects: [
      { stat: 'fireRate', value: 0.3, scalesWithStrength: false },
      { stat: 'critDamage', value: 0.3, scalesWithStrength: false },
    ],
    notes: 'Max 6 stacks: +30% Melee Attack Speed and +30% Melee Critical Damage.',
  },
  'Reactive Storm': {
    weaponCategories: ['Melee'],
    weaponNames: ['Desert Wind', 'Desert Wind Prime'],
    scalesWithStrength: true,
    effects: [{ stat: 'statusChance', value: 2.5, scalesWithStrength: true }],
    notes: '+250% Status Chance on Desert Wind, scaled by Ability Strength.',
  },
  'Fireball Frenzy': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:heat', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Heat weapon damage, scaled by Ability Strength.',
  },
  'Chromatic Blade': {
    weaponCategories: ['Melee'],
    weaponNames: ['Exalted Blade', 'Exalted Umbra Blade', 'Exalted Blade Prime'],
    scalesWithStrength: true,
    effects: [{ stat: 'statusChance', value: 3.0, scalesWithStrength: true }],
    notes: '+300% Status Chance on Exalted Blade, scaled by Ability Strength.',
  },
  'Furious Javelin': {
    weaponCategories: ['Melee'],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 0.15, scalesWithStrength: true }],
    notes: '+15% Melee Damage per enemy hit (modeled at 1 hit), scaled by Ability Strength.',
  },
  'Biting Frost': {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [
      { stat: 'critChance', value: 2.0, scalesWithStrength: false },
      { stat: 'critDamage', value: 2.0, scalesWithStrength: false },
    ],
    notes: '+200% Critical Chance and +200% Critical Damage against Frozen enemies.',
  },
  'Freeze Force': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:cold', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Cold weapon damage, scaled by Ability Strength.',
  },
  'Thermal Transfer': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:heat', value: 0.75, scalesWithStrength: true }],
    notes: '+75% elemental weapon damage (modeled as Heat), scaled by Ability Strength.',
  },
  Gastroparesis: {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: false,
    effects: [{ stat: 'element:gas', value: 0.75, scalesWithStrength: false }],
    notes: '+15% Gas damage per consumed enemy (modeled at 5 consumed = +75%).',
  },
  'Conductive Sphere': {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: true,
    effects: [{ stat: 'element:electricity', value: 0.75, scalesWithStrength: true }],
    notes: '+75% Electricity damage for projectiles passing through Arcsphere, scaled by Ability Strength.',
  },
  'Rousing Plunder': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:corrosive', value: 0.5, scalesWithStrength: true }],
    notes: '+50% extra Corrosive weapon damage cap for Plunder, scaled by Ability Strength.',
  },
  'Undying Rampage': {
    weaponCategories: ['Melee'],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 0.2, scalesWithStrength: true }],
    notes: '+20% Melee Damage per melee kill stack (modeled at 1 stack), scaled by Ability Strength.',
  },
  'Concentrated Arrow': {
    weaponCategories: ['Primary'],
    weaponNames: ['Artemis Bow', 'Artemis Bow Prime'],
    scalesWithStrength: false,
    effects: [
      { stat: 'baseCrit', value: 0.25, scalesWithStrength: false },
      { stat: 'weakCrit', value: 0.5, scalesWithStrength: false },
    ],
    notes: '+25% Base Critical Chance (+50% on Weak Points) on Artemis Bow.',
  },
  'Empowered Quiver': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'critDamage', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Critical Damage while standing on Dashwire, scaled by Ability Strength.',
  },
  'Piercing Navigator': {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: false,
    effects: [
      { stat: 'flatCrit', value: 0.5, scalesWithStrength: false },
      { stat: 'punchThrough', value: 3.0, scalesWithStrength: false },
    ],
    notes: '+50% flat Critical Chance per hit (up to +250%) and +3m Punch Through.',
  },
  'Blazing Glory': {
    weaponCategories: ['Melee'],
    scalesWithStrength: false,
    effects: [{ stat: 'element:heat', value: 0.1, scalesWithStrength: false }],
    notes: '+10% Melee Heat Damage per Glory on High kill (modeled at 1 stack).',
  },
  'Valence Formation': {
    weaponCategories: [],
    scalesWithStrength: false,
    effects: [{ stat: 'element:heat', value: 2.0, scalesWithStrength: false }],
    notes: '+200% imbued Elemental damage with guaranteed status (modeled as Heat).',
  },
  'Ballistic Bullseye': {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: false,
    effects: [{ stat: 'flatCrit', value: 0.5, scalesWithStrength: false }],
    notes: '+50% flat Critical Chance on fully charged Ballistic Battery shot.',
  },
  'Teeming Virulence': {
    weaponCategories: ['Primary'],
    scalesWithStrength: true,
    effects: [{ stat: 'critChance', value: 2.0, scalesWithStrength: true }],
    notes: '+200% Primary Critical Chance after hitting 4 enemies, scaled by Ability Strength.',
  },
  'Smite Infusion': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:radiation', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Radiation weapon damage, scaled by Ability Strength.',
  },
  'Thrall Pact': {
    weaponCategories: ['Primary'],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 1.75, scalesWithStrength: true }],
    notes: '+25% Primary Weapon Damage per active Thrall (modeled at 7 Thralls = +175%), scaled by Ability Strength.',
  },
  'Venom Dose': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:corrosive', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Corrosive weapon damage, scaled by Ability Strength.',
  },
  'Shadow Haze': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'flatCrit', value: 0.5, scalesWithStrength: true }],
    notes: '+50% flat Critical Chance against Death Harvest enemies, scaled by Ability Strength.',
  },
  'Tharros Lethality': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'critDamage', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Critical Damage vs struck enemies (doubled for Spearguns), scaled by Ability Strength.',
  },
  'Beguiling Lantern': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'finalDamageMultiplier', value: 1.0, scalesWithStrength: true }],
    notes: '+100% multiplicative Weapon Damage against attracted enemies, scaled by Ability Strength.',
  },
  'Razorwing Blitz': {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: true,
    effects: [{ stat: 'fireRate', value: 1.0, scalesWithStrength: true }],
    notes: 'Max 4 stacks: +100% Fire Rate, scaled by Ability Strength.',
  },
  "Champion's Blessing": {
    weaponCategories: ['Primary', 'Secondary'],
    scalesWithStrength: false,
    effects: [{ stat: 'critChance', value: 3.5, scalesWithStrength: false }],
    notes: 'Up to +350% Primary and Secondary Critical Chance at max heal.',
  },
  Enraged: {
    weaponCategories: ['Melee'],
    weaponNames: ["Valkyr Talons", "Valkyr Prime Talons"],
    scalesWithStrength: false,
    effects: [
      { stat: 'damage', value: 3.5, scalesWithStrength: false },
      { stat: 'critChance', value: 3.5, scalesWithStrength: false },
    ],
    notes: '+350% Damage and +350% Critical Chance on Hysteria.',
  },
  'Shock Trooper': {
    weaponCategories: [],
    scalesWithStrength: true,
    effects: [{ stat: 'element:electricity', value: 1.0, scalesWithStrength: true }],
    notes: '+100% Electricity weapon damage, scaled by Ability Strength.',
  },
  'Critical Surge': {
    weaponCategories: ['Primary'],
    scalesWithStrength: true,
    effects: [{ stat: 'critChance', value: 2.5, scalesWithStrength: true }],
    notes: 'Up to +250% Primary Critical Chance after teleporting to a Reservoir, scaled by Ability Strength.',
  },
  'Primal Rage': {
    weaponCategories: ['Melee'],
    weaponNames: ['Iron Staff', 'Iron Staff Prime'],
    scalesWithStrength: false,
    effects: [{ stat: 'critChance', value: 1.5, scalesWithStrength: false }],
    notes: 'Up to +150% Melee Critical Chance on Iron Staff.',
  },
  'Merulina Guardian': {
    weaponCategories: ['Secondary'],
    scalesWithStrength: false,
    effects: [
      { stat: 'fireRate', value: 2.0, scalesWithStrength: false },
      { stat: 'reload', value: 2.0, scalesWithStrength: false },
    ],
    notes: '+200% Fire Rate and +200% Reload Speed on Secondary weapons.',
  },
  'Airburst Rounds': {
    weaponCategories: ['Secondary'],
    scalesWithStrength: true,
    effects: [{ stat: 'damage', value: 0.4, scalesWithStrength: true }],
    notes: '+40% Secondary Damage per enemy hit (modeled at 1 hit), scaled by Ability Strength.',
  },
};

const WARFRAME_PASSIVE_BUFFS = {
  Ash: {
    effects: [{ stat: 'statusDamage', value: 0.25, scalesWithStrength: false }],
    notes: 'Passive: +25% Slash status damage (+50% Slash duration).',
  },
  'Cyte-09': {
    effects: [{ stat: 'weakCrit', value: 1.0, scalesWithStrength: false }],
    notes: 'Passive: Weak Point kills add +1% Weak Point Crit Chance (modeled at +100%; stacks up to +300%).',
  },
  Dante: {
    effects: [{ stat: 'statusChance', value: 0.5, scalesWithStrength: false }],
    notes: 'Passive: +50% Status Chance against fully scanned targets.',
  },
  Excalibur: {
    weaponCategories: ['Melee'],
    effects: [
      { stat: 'damage', value: 0.1, scalesWithStrength: false },
      { stat: 'fireRate', value: 0.1, scalesWithStrength: false },
    ],
    notes: 'Passive: +10% Melee Damage and +10% Attack Speed with swords.',
  },
  Garuda: {
    effects: [{ stat: 'finalDamageMultiplier', value: 1.0, scalesWithStrength: false }],
    notes: "Passive (Death's Gate): up to +100% multiplicative weapon damage.",
  },
  Narin: {
    weaponCategories: ['Primary', 'Secondary'],
    effects: [{ stat: 'element:cold', value: 0.5, scalesWithStrength: false }],
    notes: 'Passive: Sangodae pickup grants extra Cold damage on Primary and Secondary weapons.',
  },
  Uriel: {
    effects: [
      { stat: 'fireRate', value: 0.35, scalesWithStrength: false },
      { stat: 'element:heat', value: 0.5, scalesWithStrength: false },
    ],
    notes: 'Passive (Vythelas runes): grants bonus Fire Rate and Heat weapon damage.',
  },
  Yareli: {
    weaponCategories: ['Secondary'],
    effects: [{ stat: 'critChance', value: 2.0, scalesWithStrength: false }],
    notes: 'Passive: +200% Critical Chance for Secondary weapons while moving.',
  },
  Zephyr: {
    effects: [{ stat: 'critChance', value: 1.5, scalesWithStrength: false }],
    notes: 'Passive: +150% Critical Chance while airborne.',
  },
};

async function fetchWikiPages(titles) {
  const out = {};
  for (let i = 0; i < titles.length; i += 6) {
    const chunk = titles.slice(i, i + 6);
    const url = new URL(WIKI_API);
    url.searchParams.set('action', 'query');
    url.searchParams.set('prop', 'revisions');
    url.searchParams.set('rvprop', 'content|timestamp');
    url.searchParams.set('rvslots', 'main');
    url.searchParams.set('format', 'json');
    url.searchParams.set('formatversion', '2');
    url.searchParams.set('titles', chunk.join('|'));
    const res = await fetch(url, {
      headers: { 'User-Agent': 'VoidArsenal/1.0 (+https://github.com/nayneyT/wfdamagecalc)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${chunk.join(', ')}`);
    const data = await res.json();
    for (const page of data.query?.pages || []) {
      if (!page.missing) {
        const rev = page.revisions?.[0];
        out[page.title] = rev?.slots?.main?.content || rev?.content || '';
      }
    }
  }
  return out;
}

function buildWarframesCategory(rawPages, modRecords, date) {
  const wfData = lua(rawPages['Module:Warframes/data']).Warframes || {};
  const abData = lua(rawPages['Module:Ability/data']).Ability || {};
  const augmentsByFrame = new Map();
  for (const mod of modRecords || []) {
    if (!mod?.type) continue;
    if (!augmentsByFrame.has(mod.type)) augmentsByFrame.set(mod.type, []);
    augmentsByFrame.get(mod.type).push(mod);
  }
  const source = {
    url: 'https://wiki.warframe.com/w/Module:Warframes/data',
    snapshot: date,
    license: 'CC BY-NC-SA 3.0',
  };

  // Group Prime / Umbra variants under their base Warframe name
  const variantsByBase = new Map();
  for (const [name, wf] of Object.entries(wfData)) {
    if (!wf || typeof wf !== 'object' || NON_PLAYER_WARFRAMES.has(name)) continue;
    const baseName = name.replace(/ (Prime|Umbra)$/, '');
    if (!variantsByBase.has(baseName)) variantsByBase.set(baseName, []);
    variantsByBase.get(baseName).push(name);
  }

  const records = [];
  for (const [name, wf] of Object.entries(wfData)) {
    if (!wf || typeof wf !== 'object' || NON_PLAYER_WARFRAMES.has(name)) continue;
    if (/ (Prime|Umbra)$/.test(name)) continue;

    const passiveBuff = WARFRAME_PASSIVE_BUFFS[name] || null;
    const passive = {
      id: slug(name + '-passive'),
      key: 0,
      name: 'Passive',
      description: cleanWikiText(wf.Passive || ''),
      toggleable: !!passiveBuff,
      scalesWithStrength: false,
      weaponCategories: passiveBuff?.weaponCategories || [],
      effects: passiveBuff?.effects || [],
      notes: passiveBuff?.notes || '',
    };

    const abilities = (Array.isArray(wf.Abilities) ? wf.Abilities : []).map((abName, idx) => {
      const ab = abData[abName] || {};
      const buff = WARFRAME_ABILITY_BUFFS[abName] || null;
      const iconFile = ab.Icon || '';
      const abId = slug(abName);
      return {
        id: abId,
        key: ab.Key ?? idx + 1,
        name: abName,
        description: cleanWikiText(ab.Description || ''),
        augment: buff?.augment || '',
        toggleable: !!buff,
        scalesWithStrength: !!buff?.scalesWithStrength,
        weaponCategories: buff?.weaponCategories || [],
        effects: buff?.effects || [],
        notes: buff?.notes || '',
        icon: iconFile ? 'images/abilities/' + abId + '.png' : '',
        iconSource: iconFile ? wikiImageURL(iconFile) : '',
        iconFile,
        wiki: 'https://wiki.warframe.com/w/' + encodeURIComponent((ab.Link || abName).replaceAll(' ', '_')),
      };
    });

    const augments = (augmentsByFrame.get(name) || [])
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((mod) => {
        const buff = WARFRAME_AUGMENT_BUFFS[mod.name] || null;
        return {
          id: mod.id,
          name: mod.name,
          description: mod.description || '',
          toggleable: !!buff,
          scalesWithStrength: !!buff?.scalesWithStrength,
          weaponCategories: buff?.weaponCategories || [],
          weaponNames: buff?.weaponNames || [],
          effects: buff?.effects || [],
          notes: buff?.notes || '',
          wiki: mod.wiki || '',
        };
      });

    const imageFile = wf.Portrait || wf.Image || '';
    records.push({
      id: slug(name),
      name,
      variants: (variantsByBase.get(name) || [name]).sort(),
      health: wf.Health ?? null,
      shield: wf.Shield ?? null,
      armor: wf.Armor ?? null,
      energy: wf.Energy ?? null,
      sprint: wf.Sprint ?? null,
      progenitor: wf.Progenitor || '',
      passive,
      abilities,
      augments,
      image: 'images/placeholder.svg',
      imageSource: imageFile ? 'https://wiki.warframe.com/w/File:' + encodeURIComponent(imageFile) : '',
      wiki: 'https://wiki.warframe.com/w/' + encodeURIComponent((wf.Link || name).replaceAll(' ', '_')),
      source,
    });
  }

  records.sort((a, b) => a.name.localeCompare(b.name));
  return {
    category: 'warframes',
    schemaVersion: 1,
    snapshot: date,
    sources: [
      source,
      {
        url: 'https://wiki.warframe.com/w/Module:Ability/data',
        snapshot: date,
        license: 'CC BY-NC-SA 3.0',
      },
    ],
    records,
  };
}

function replaceOrInsertEmbeddedCategory(html, category, database) {
  const opening = `<script type="application/json" id="data-${category}">`;
  const packed = JSON.stringify(database).replaceAll('</', '<\\/');
  const start = html.indexOf(opening);
  if (start >= 0) {
    const payloadStart = start + opening.length;
    const payloadEnd = html.indexOf('</script>', payloadStart);
    if (payloadEnd < 0) throw new Error(`Missing closing </script> for data-${category}`);
    return html.slice(0, payloadStart) + packed + html.slice(payloadEnd);
  }
  const anchor = '<script type="application/json" id="data-weapons">';
  const anchorIdx = html.indexOf(anchor);
  if (anchorIdx < 0) throw new Error('Could not find embedded data anchor in index.html');
  return html.slice(0, anchorIdx) + opening + packed + '</script>\n    ' + html.slice(anchorIdx);
}

async function main() {
  const args = process.argv.slice(2);
  const cacheFlag = args.indexOf('--cache');
  const today = new Date().toISOString().slice(0, 10);

  let rawPages;
  if (cacheFlag >= 0 && args[cacheFlag + 1]) {
    rawPages = JSON.parse(fs.readFileSync(args[cacheFlag + 1], 'utf8'));
    console.log('Loaded Wiki cache with', Object.keys(rawPages).length, 'pages');
  } else {
    console.log('Fetching', ALL_MODULES.length, 'Warframe Wiki modules...');
    rawPages = await fetchWikiPages(ALL_MODULES);
  }

  // Load current local database
  const localDb = {};
  for (const file of fs.readdirSync(DATA_DIR)) {
    if (!file.endsWith('.json')) continue;
    const cat = file.replace(/\.json$/, '');
    localDb[cat] = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  }

  const online = await normalizeOnlineModules(rawPages, localDb, today);
  const { candidate, summary } = mergeOnlineCatalogue(localDb, online, localDb);

  // Fix Wiki Module:Mods/data copy-paste Type typos confirmed by InternalName
  const modTypeFixes = {
    overkill: 'Shotgun',
    'crack-shot': 'Pistol',
  };
  // Update 45: Tau reworked IPS mods (Module:Mods/data still lags behind the patch notes)
  const u45IpsUpdates = {
    // Impact (13)
    rupture: { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    'crash-course': {
      desc: '+180% Impact\n+60% Damage',
      effects: [
        { stat: 'element:impact', value: 1.8 },
        { stat: 'damage', value: 0.6 },
      ],
    },
    disruptor: { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    'full-contact': {
      desc: '+180% Impact\n+60% Damage',
      effects: [
        { stat: 'element:impact', value: 1.8 },
        { stat: 'damage', value: 0.6 },
      ],
    },
    'concussion-rounds': { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    pummel: {
      desc: '+180% Impact\n+60% Damage',
      effects: [
        { stat: 'element:impact', value: 1.8 },
        { stat: 'damage', value: 0.6 },
      ],
    },
    'saxum-spittle': {
      desc: '+120% Impact\n+60% Status Chance',
      effects: [
        { stat: 'element:impact', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'heavy-trauma': { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    'primed-heavy-trauma': { desc: '+275% Impact', effects: [{ stat: 'element:impact', value: 2.75 }] },
    'collision-force': {
      desc: '+180% Impact\n+60% Melee Damage',
      effects: [
        { stat: 'element:impact', value: 1.8 },
        { stat: 'damage', value: 0.6 },
      ],
    },
    'saxum-thorax': {
      desc: '+120% Impact\n+60% Status Chance',
      effects: [
        { stat: 'element:impact', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'comet-blast': { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    'meteor-crash': { desc: '+150% Impact', effects: [{ stat: 'element:impact', value: 1.5 }] },
    // Puncture (14)
    'piercing-hit': { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    'piercing-caliber': {
      desc: '+180% Puncture\n+1 Max Puncture Status Stacks',
      effects: [{ stat: 'element:puncture', value: 1.8 }],
      limitations: ['+1 Max Puncture Status stack bonus is not modeled.'],
    },
    flechette: { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    'breach-loader': {
      desc: '+180% Puncture\n+1 Max Puncture Status Stacks',
      effects: [{ stat: 'element:puncture', value: 1.8 }],
      limitations: ['+1 Max Puncture Status stack bonus is not modeled.'],
    },
    'accelerated-blast': {
      desc: '+90% Puncture\n+60% Fire Rate',
      effects: [
        { stat: 'element:puncture', value: 0.9 },
        { stat: 'fireRate', value: 0.6 },
      ],
    },
    'no-return': { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    bore: {
      desc: '+180% Puncture\n+1 Max Puncture Status Stacks',
      effects: [{ stat: 'element:puncture', value: 1.8 }],
      limitations: ['+1 Max Puncture Status stack bonus is not modeled.'],
    },
    'jugulus-spines': {
      desc: '+120% Puncture\n+60% Status Chance',
      effects: [
        { stat: 'element:puncture', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'sundering-strike': { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    'auger-strike': {
      desc: '+180% Puncture\n+1 Max Puncture Status Stacks',
      effects: [{ stat: 'element:puncture', value: 1.8 }],
      limitations: ['+1 Max Puncture Status stack bonus is not modeled.'],
    },
    'jugulus-barbs': {
      desc: '+120% Puncture\n+60% Status Chance',
      effects: [
        { stat: 'element:puncture', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'rending-strike': {
      desc: '+110% Puncture\n+90% Slash',
      effects: [
        { stat: 'element:puncture', value: 1.1 },
        { stat: 'element:slash', value: 0.9 },
      ],
    },
    'quasar-drill': { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    'nebula-bore': { desc: '+150% Puncture', effects: [{ stat: 'element:puncture', value: 1.5 }] },
    // Slash (13)
    'sawtooth-clip': { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
    'fanged-fusillade': {
      desc: '+180% Slash\n+45% Status Duration',
      effects: [
        { stat: 'element:slash', value: 1.8 },
        { stat: 'statusDuration', value: 0.45 },
      ],
    },
    shredder: { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
    'sweeping-serration': {
      desc: '+180% Slash\n+45% Status Duration',
      effects: [
        { stat: 'element:slash', value: 1.8 },
        { stat: 'statusDuration', value: 0.45 },
      ],
    },
    'razor-shot': { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
    maim: {
      desc: '+180% Slash\n+45% Status Duration',
      effects: [
        { stat: 'element:slash', value: 1.8 },
        { stat: 'statusDuration', value: 0.45 },
      ],
    },
    'carnis-stinger': {
      desc: '+120% Slash\n+60% Status Chance',
      effects: [
        { stat: 'element:slash', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'jagged-edge': { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
    'buzz-kill': {
      desc: '+180% Slash\n+45% Status Duration',
      effects: [
        { stat: 'element:slash', value: 1.8 },
        { stat: 'statusDuration', value: 0.45 },
      ],
    },
    'carnis-mandible': {
      desc: '+120% Slash\n+60% Status Chance',
      effects: [
        { stat: 'element:slash', value: 1.2 },
        { stat: 'statusChance', value: 0.6 },
      ],
    },
    'amar-s-contempt': {
      desc: '+90% Melee Damage\n+60% Slash',
      effects: [
        { stat: 'damage', value: 0.9 },
        { stat: 'element:slash', value: 0.6 },
      ],
    },
    'zodiac-shred': { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
    'astral-slash': { desc: '+150% Slash', effects: [{ stat: 'element:slash', value: 1.5 }] },
  };
  const fmtPctLine = (val, label) => {
    const num = (val * 100).toFixed(1).replace(/\.0$/, '');
    return `+${num}% ${label}`;
  };
  const statLabel = (stat) =>
    stat.startsWith('element:')
      ? stat[8].toUpperCase() + stat.slice(9)
      : {
          damage: 'Damage',
          statusChance: 'Status Chance',
          statusDuration: 'Status Duration',
          fireRate: 'Fire Rate',
        }[stat] || stat;

  const modWikiRaw = lua(rawPages['Module:Mods/data']).Mods || {};
  for (const rec of candidate.mods?.records || []) {
    if (modTypeFixes[rec.id]) {
      rec.type = modTypeFixes[rec.id];
      rec.compatibility = modTypeFixes[rec.id];
    }
    if (!rec.rarity && modWikiRaw[rec.name]?.Rarity) {
      rec.rarity = modWikiRaw[rec.name].Rarity;
    }
    const u45 = u45IpsUpdates[rec.id];
    if (u45) {
      const maxRank = rec.maxRank ?? 5;
      rec.description = u45.desc;
      rec.effects = u45.effects.map((e) => ({ ...e }));
      rec.rankEffects = Array.from({ length: maxRank + 1 }, (_, r) =>
        u45.effects.map((e) => ({ ...e, value: (e.value * (r + 1)) / (maxRank + 1) })),
      );
      rec.rankDescriptions = Array.from({ length: maxRank + 1 }, (_, r) => {
        if (r === maxRank) return u45.desc;
        return u45.effects
          .map((e) => fmtPctLine((e.value * (r + 1)) / (maxRank + 1), statLabel(e.stat)))
          .join('\n');
      });
      rec.limitations = u45.limitations ? [...u45.limitations] : [];
      if (rec.source) rec.source.snapshot = today;
    }
  }

  // Register new weapon, mod, arcane, and enemy artwork from imageSource/iconSource
  const manifestPath = path.join(ROOT, 'images', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const manifestByLocal = new Map(manifest.assets.map((a) => [a.local, a]));
  const extraImageSources = {};
  const registerAsset = (local, wikiFile, owner) => {
    if (!local || !wikiFile) return;
    const url = wikiImageURL(wikiFile);
    extraImageSources[local] = url;
    const existing = manifestByLocal.get(local);
    if (existing) {
      existing.url = url;
    } else {
      const entry = {
        file: wikiFile,
        local,
        owners: [owner],
        url,
        bytes: 0,
        sourcePage: 'https://wiki.warframe.com/w/File:' + encodeURIComponent(wikiFile),
        provider: 'Warframe Wiki',
      };
      manifest.assets.push(entry);
      manifestByLocal.set(local, entry);
    }
  };

  const catImagePrefix = {
    weapons: 'images/weapons/weapon-',
    mods: 'images/mods/mod-',
    arcanes: 'images/mods/arcane-',
    enemies: 'images/enemies/',
  };
  for (const [cat, prefix] of Object.entries(catImagePrefix)) {
    for (const rec of candidate[cat]?.records || []) {
      const imgFile = wikiFileFromSource(rec.imageSource);
      if (imgFile && (!rec.image || rec.image === 'images/placeholder.svg')) {
        const clean = sanitizeFilename(imgFile);
        if (clean) {
          rec.image = prefix + clean;
          registerAsset(rec.image, imgFile, `${cat}/${rec.id}`);
        }
      }
      if (cat === 'mods') {
        const iconFile = wikiFileFromSource(rec.iconSource);
        if (iconFile && !rec.icon) {
          const clean = sanitizeFilename(iconFile);
          if (clean) {
            rec.icon = 'images/mods/icons/wiki/' + clean;
            registerAsset(rec.icon, iconFile, `mods/${rec.id}/icon`);
          }
        }
      }
    }
  }

  // Update snapshot dates on synced categories
  const syncedCats = ['weapons', 'mods', 'arcanes', 'enemies', 'factions', 'modular-parts', 'stances'];
  for (const cat of syncedCats) {
    if (!candidate[cat]) continue;
    candidate[cat].snapshot = today;
    fs.writeFileSync(
      path.join(DATA_DIR, `${cat}.json`),
      JSON.stringify(candidate[cat], null, 2) + '\n',
      'utf8',
    );
  }

  // Update riven-tables.json (Update 45 1.5x IPS Riven buff)
  const rivenTables = localDb['riven-tables'];
  rivenTables.snapshot = today;
  const ipsUpdated = {
    'element:impact': { Rifle: 1.79955, Shotgun: 1.79955, Pistol: 1.79955, Archgun: 1.35, Melee: 1.7955 },
    'element:puncture': { Rifle: 1.799955, Shotgun: 1.799955, Pistol: 1.799955, Archgun: 1.35, Melee: 1.799955 },
    'element:slash': { Rifle: 1.79955, Shotgun: 1.79955, Pistol: 1.79955, Archgun: 1.35, Melee: 1.7955 },
  };
  for (const rec of rivenTables.records) {
    if (ipsUpdated[rec.id]) {
      rec.values = ipsUpdated[rec.id];
      if (rec.source) rec.source.snapshot = today;
    }
  }
  fs.writeFileSync(
    path.join(DATA_DIR, 'riven-tables.json'),
    JSON.stringify(rivenTables, null, 2) + '\n',
    'utf8',
  );

  // Update rules.json (add bind, marrow, rend status icons)
  const rules = localDb.rules;
  rules.snapshot = today;
  if (rules.records?.[0]?.statusIcons) {
    rules.records[0].statusIcons.bind = 'images/status/IconBind.png';
    rules.records[0].statusIcons.marrow = 'images/status/IconMarrow.png';
    rules.records[0].statusIcons.rend = 'images/status/IconRend.png';
  }
  fs.writeFileSync(path.join(DATA_DIR, 'rules.json'), JSON.stringify(rules, null, 2) + '\n', 'utf8');

  // Build data/warframes.json (including Warframe Augments from mods.json)
  const warframes = buildWarframesCategory(rawPages, candidate.mods?.records || localDb.mods.records, today);

  // Register Warframe ability icons and status icons in images/manifest.json and index.html image-sources
  const abilityIconMap = {
    ...extraImageSources,
    'images/status/IconBind.png': wikiImageURL('IconBind(xWhite).png'),
    'images/status/IconMarrow.png': wikiImageURL('IconMarrow(xWhite).png'),
    'images/status/IconRend.png': wikiImageURL('IconRend(xWhite).png'),
  };
  for (const wf of warframes.records) {
    for (const ab of wf.abilities) {
      if (ab.icon && ab.iconSource) {
        abilityIconMap[ab.icon] = ab.iconSource;
        registerAsset(ab.icon, ab.iconFile || path.basename(ab.icon), `warframes/${wf.id}/abilities/${ab.id}`);
      }
      delete ab.iconFile;
    }
  }
  for (const a of manifest.assets) {
    if (abilityIconMap[a.local]) a.url = abilityIconMap[a.local];
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(DATA_DIR, 'warframes.json'),
    JSON.stringify(warframes, null, 2) + '\n',
    'utf8',
  );

  // Re-embed all updated categories in index.html
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const imgOpen = '<script type="application/json" id="image-sources">';
  const imgStart = html.indexOf(imgOpen);
  if (imgStart >= 0) {
    const pStart = imgStart + imgOpen.length;
    const pEnd = html.indexOf('</script>', pStart);
    const imgSources = JSON.parse(html.slice(pStart, pEnd));
    Object.assign(imgSources, abilityIconMap);
    html =
      html.slice(0, pStart) +
      JSON.stringify(imgSources).replaceAll('</', '<\\/') +
      html.slice(pEnd);
  }
  for (const cat of [...syncedCats, 'riven-tables', 'rules']) {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${cat}.json`), 'utf8'));
    html = replaceOrInsertEmbeddedCategory(html, cat, data);
  }
  html = replaceOrInsertEmbeddedCategory(html, 'warframes', warframes);
  fs.writeFileSync(path.join(ROOT, 'index.html'), html, 'utf8');

  console.log('\n=== Sync Summary ===');
  for (const row of summary) {
    console.log(
      `  ${row.category.padEnd(20)} +${row.added} added, ${row.updated} updated, ${row.preserved} preserved, ${row.retained} retained`,
    );
  }
  const toggleableCount = warframes.records.reduce(
    (n, wf) => n + (wf.passive.toggleable ? 1 : 0) + wf.abilities.filter((a) => a.toggleable).length,
    0,
  );
  console.log(
    `  ${'warframes'.padEnd(20)} ${warframes.records.length} Warframes (${toggleableCount} toggleable weapon-buff abilities/passives)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
