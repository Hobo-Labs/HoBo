import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import type { TilePoint, TileRect, WorldState } from "./model.js";

export interface LayoutRoom {
	rect: TileRect;
	color: string;
}

export interface WorldLayout {
	version: 1;
	grid: { w: number; h: number };
	rooms: Record<string, LayoutRoom>;
	desks: Record<string, TilePoint>;
	corridors: Record<string, TilePoint[]>;
}

const ROOM_PALETTE = [
	"#7c4dff",
	"#00acc1",
	"#43a047",
	"#fb8c00",
	"#e53935",
	"#8e24aa",
];

export const MIN_ROOM_W = 3;
export const MIN_ROOM_H = 3;
export const MAX_GRID = 512;

export function rectsOverlap(a: TileRect, b: TileRect): boolean {
	return (
		a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
	);
}

export function insideRect(p: TilePoint, r: TileRect): boolean {
	return p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
}

export function stationCampIds(state: WorldState, stationId: string): string[] {
	const yardIds = new Set(
		Object.values(state.yards)
			.filter((y) => y.stationId === stationId)
			.map((y) => y.id),
	);
	return Object.values(state.camps)
		.filter((c) => yardIds.has(c.yardId))
		.map((c) => c.id);
}

function stationJunctionIds(state: WorldState, campIds: Set<string>): string[] {
	return Object.values(state.junctions)
		.filter((j) => campIds.has(j.fromCampId) && campIds.has(j.toCampId))
		.map((j) => j.id);
}

export function deriveLayout(
	state: WorldState,
	stationId: string,
): WorldLayout {
	const campIds = stationCampIds(state, stationId);
	const yardOrder = Object.values(state.yards)
		.filter((y) => y.stationId === stationId)
		.map((y) => y.id);
	const rooms: Record<string, LayoutRoom> = {};
	let maxX = 8;
	let maxY = 8;
	for (const campId of campIds) {
		const camp = state.camps[campId];
		if (camp === undefined) continue;
		const colorIdx = Math.max(0, yardOrder.indexOf(camp.yardId));
		rooms[campId] = {
			rect: { ...camp.rect },
			color: ROOM_PALETTE[colorIdx % ROOM_PALETTE.length] ?? "#7c4dff",
		};
		maxX = Math.max(maxX, camp.rect.x + camp.rect.w);
		maxY = Math.max(maxY, camp.rect.y + camp.rect.h);
	}
	const desks: Record<string, TilePoint> = {};
	for (const ch of Object.values(state.characters)) {
		if (ch.stationId !== stationId) continue;
		desks[ch.id] = { ...ch.desk };
	}
	const corridors: Record<string, TilePoint[]> = {};
	for (const jnId of stationJunctionIds(state, new Set(campIds))) {
		const jn = state.junctions[jnId];
		if (jn !== undefined) corridors[jnId] = jn.corridor.map((t) => ({ ...t }));
	}
	return {
		version: 1,
		grid: { w: maxX + 10, h: maxY + 8 },
		rooms,
		desks,
		corridors,
	};
}

export function syncLayout(state: WorldState, stationId: string): WorldLayout {
	const existing = state.layouts[stationId];
	if (existing === undefined) {
		const derived = deriveLayout(state, stationId);
		state.layouts[stationId] = derived;
		return derived;
	}
	const campIds = stationCampIds(state, stationId);
	const yardOrder = Object.values(state.yards)
		.filter((y) => y.stationId === stationId)
		.map((y) => y.id);
	for (const campId of campIds) {
		const camp = state.camps[campId];
		if (camp === undefined || existing.rooms[campId] !== undefined) continue;
		const colorIdx = Math.max(0, yardOrder.indexOf(camp.yardId));
		existing.rooms[campId] = {
			rect: { ...camp.rect },
			color: ROOM_PALETTE[colorIdx % ROOM_PALETTE.length] ?? "#7c4dff",
		};
		existing.grid.w = Math.max(existing.grid.w, camp.rect.x + camp.rect.w + 10);
		existing.grid.h = Math.max(existing.grid.h, camp.rect.y + camp.rect.h + 8);
	}
	for (const ch of Object.values(state.characters)) {
		if (ch.stationId === stationId && existing.desks[ch.id] === undefined) {
			existing.desks[ch.id] = { ...ch.desk };
		}
	}
	for (const jnId of stationJunctionIds(state, new Set(campIds))) {
		const jn = state.junctions[jnId];
		if (jn !== undefined && existing.corridors[jnId] === undefined) {
			existing.corridors[jnId] = jn.corridor.map((t) => ({ ...t }));
		}
	}
	return existing;
}

export function applyLayout(
	state: WorldState,
	stationId: string,
	layout: WorldLayout,
): void {
	for (const [campId, room] of Object.entries(layout.rooms)) {
		const camp = state.camps[campId];
		if (camp !== undefined) camp.rect = { ...room.rect };
	}
	for (const [charId, desk] of Object.entries(layout.desks)) {
		const ch = state.characters[charId];
		if (ch !== undefined) {
			ch.desk = { ...desk };
			ch.position = { ...desk };
			ch.path = [];
		}
	}
	for (const [jnId, corridor] of Object.entries(layout.corridors)) {
		const jn = state.junctions[jnId];
		if (jn !== undefined) jn.corridor = corridor.map((t) => ({ ...t }));
	}
	state.layouts[stationId] = structuredClone(layout);
}

function integerOf(value: JsonValue | undefined): number | undefined {
	return isJsonNumber(value) && Number.isInteger(value) ? value : undefined;
}

function parsePoint(value: JsonValue | undefined): TilePoint | undefined {
	if (!isJsonObject(value)) return undefined;
	const x = integerOf(value.x);
	const y = integerOf(value.y);
	return x === undefined || y === undefined ? undefined : { x, y };
}

function parseRect(value: JsonValue | undefined): TileRect | undefined {
	if (!isJsonObject(value)) return undefined;
	const x = integerOf(value.x);
	const y = integerOf(value.y);
	const w = integerOf(value.w);
	const h = integerOf(value.h);
	return x === undefined ||
		y === undefined ||
		w === undefined ||
		h === undefined
		? undefined
		: { x, y, w, h };
}

function parseGrid(
	value: JsonValue | undefined,
): { w: number; h: number } | undefined {
	if (!isJsonObject(value)) return undefined;
	const w = integerOf(value.w);
	const h = integerOf(value.h);
	if (w === undefined || h === undefined) return undefined;
	if (w < 8 || h < 8 || w > MAX_GRID || h > MAX_GRID) return undefined;
	return { w, h };
}

function parseCorridor(value: JsonValue | undefined): TilePoint[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const tiles: TilePoint[] = [];
	for (const entry of value) {
		const tile = parsePoint(entry);
		if (tile === undefined) return undefined;
		tiles.push(tile);
	}
	return tiles;
}

function keyedEntries(value: JsonValue | undefined): JsonObject | undefined {
	return isJsonObject(value) ? value : undefined;
}

export function isContiguous(path: TilePoint[]): boolean {
	for (let i = 1; i < path.length; i += 1) {
		const a = path[i - 1];
		const b = path[i];
		if (a === undefined || b === undefined) return false;
		if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) !== 1) return false;
	}
	return true;
}

export interface LayoutValidation {
	layout: WorldLayout | undefined;
	reasons: string[];
}

export function validateLayout<T>(
	raw: T,
	state: WorldState,
	stationId: string,
): LayoutValidation {
	const reasons: string[] = [];
	if (!isJsonObject(raw)) {
		return { layout: undefined, reasons: ["layout must be a JSON object"] };
	}
	const candidate: JsonObject = raw;
	if (candidate.version !== 1) reasons.push("version must be 1");
	const grid = parseGrid(candidate.grid);
	if (grid === undefined) {
		reasons.push(`grid must be integer w/h within 8..${MAX_GRID}`);
	}
	const rawRooms = keyedEntries(candidate.rooms);
	if (rawRooms === undefined) {
		reasons.push("rooms must be an object keyed by campId");
	}
	const rawDesks = keyedEntries(candidate.desks);
	if (rawDesks === undefined) {
		reasons.push("desks must be an object keyed by characterId");
	}
	const rawCorridors = keyedEntries(candidate.corridors);
	if (rawCorridors === undefined) {
		reasons.push("corridors must be an object keyed by junctionId");
	}
	if (
		reasons.length > 0 ||
		grid === undefined ||
		rawRooms === undefined ||
		rawDesks === undefined ||
		rawCorridors === undefined
	) {
		return { layout: undefined, reasons };
	}

	const campIds = stationCampIds(state, stationId);
	const campSet = new Set(campIds);
	const characters = Object.values(state.characters).filter(
		(c) => c.stationId === stationId,
	);
	const junctionIds = new Set(stationJunctionIds(state, campSet));

	for (const campId of campIds) {
		if (rawRooms[campId] === undefined)
			reasons.push(`missing room for camp ${campId}`);
	}
	const rooms: Record<string, LayoutRoom> = {};
	const roomRects = new Map<string, TileRect>();
	for (const [campId, room] of Object.entries(rawRooms)) {
		if (!campSet.has(campId)) {
			reasons.push(`room for unknown camp ${campId}`);
			continue;
		}
		const rect = isJsonObject(room) ? parseRect(room.rect) : undefined;
		if (rect === undefined) {
			reasons.push(`room ${campId}: rect must be integer x/y/w/h`);
			continue;
		}
		roomRects.set(campId, rect);
		if (rect.w < MIN_ROOM_W || rect.h < MIN_ROOM_H) {
			reasons.push(`room ${campId}: smaller than ${MIN_ROOM_W}x${MIN_ROOM_H}`);
		}
		if (
			rect.x < 0 ||
			rect.y < 0 ||
			rect.x + rect.w > grid.w ||
			rect.y + rect.h > grid.h
		) {
			reasons.push(`room ${campId}: outside the grid`);
		}
		const color = isJsonObject(room) ? room.color : undefined;
		if (!isJsonString(color) || color.length === 0) {
			reasons.push(`room ${campId}: color must be a non-empty string`);
			continue;
		}
		rooms[campId] = { rect, color };
	}
	const roomEntries = [...roomRects.entries()];
	for (let i = 0; i < roomEntries.length; i += 1) {
		for (let j = i + 1; j < roomEntries.length; j += 1) {
			const a = roomEntries[i];
			const b = roomEntries[j];
			if (a !== undefined && b !== undefined && rectsOverlap(a[1], b[1])) {
				reasons.push(`rooms overlap: ${a[0]} and ${b[0]}`);
			}
		}
	}

	for (const ch of characters) {
		if (rawDesks[ch.id] === undefined)
			reasons.push(`missing desk for character ${ch.id}`);
	}
	const desks: Record<string, TilePoint> = {};
	const seenDesks = new Map<string, string>();
	for (const [charId, rawDesk] of Object.entries(rawDesks)) {
		const ch = state.characters[charId];
		if (ch === undefined || ch.stationId !== stationId) {
			reasons.push(`desk for unknown character ${charId}`);
			continue;
		}
		const desk = parsePoint(rawDesk);
		if (desk === undefined) {
			reasons.push(`desk ${charId}: must be integer x/y`);
			continue;
		}
		desks[charId] = desk;
		const roomRect = roomRects.get(ch.campId);
		if (roomRect !== undefined && !insideRect(desk, roomRect)) {
			reasons.push(`desk ${charId}: outside room ${ch.campId}`);
		}
		const key = `${desk.x},${desk.y}`;
		const other = seenDesks.get(key);
		if (other !== undefined)
			reasons.push(`desks coincide: ${other} and ${charId}`);
		seenDesks.set(key, charId);
	}

	for (const jnId of junctionIds) {
		if (rawCorridors[jnId] === undefined)
			reasons.push(`missing corridor for junction ${jnId}`);
	}
	const corridors: Record<string, TilePoint[]> = {};
	for (const [jnId, rawCorridor] of Object.entries(rawCorridors)) {
		if (!junctionIds.has(jnId)) {
			reasons.push(`corridor for unknown junction ${jnId}`);
			continue;
		}
		const corridor = parseCorridor(rawCorridor);
		if (corridor === undefined) {
			reasons.push(
				`corridor ${jnId}: must be a non-empty array of integer tiles`,
			);
			continue;
		}
		corridors[jnId] = corridor;
		if (!isContiguous(corridor)) {
			reasons.push(`corridor ${jnId}: tiles are not contiguous`);
		}
		for (const tile of corridor) {
			if (tile.x < 0 || tile.y < 0 || tile.x >= grid.w || tile.y >= grid.h) {
				reasons.push(
					`corridor ${jnId}: tile ${tile.x},${tile.y} outside the grid`,
				);
				break;
			}
		}
		for (const tile of corridor) {
			const blocking = roomEntries.find(([, rect]) => insideRect(tile, rect));
			if (blocking !== undefined) {
				reasons.push(
					`corridor ${jnId}: tile ${tile.x},${tile.y} inside room ${blocking[0]}`,
				);
				break;
			}
		}
	}

	if (reasons.length > 0) return { layout: undefined, reasons };
	return {
		layout: {
			version: 1,
			grid,
			rooms,
			desks,
			corridors,
		},
		reasons: [],
	};
}

export function findPath(
	grid: { w: number; h: number },
	blocked: TileRect[],
	start: TilePoint,
	goal: TilePoint,
): TilePoint[] | undefined {
	const key = (x: number, y: number) => `${x},${y}`;
	const free = (x: number, y: number): boolean => {
		if (x < 0 || y < 0 || x >= grid.w || y >= grid.h) return false;
		if (x === goal.x && y === goal.y) return true;
		return !blocked.some(
			(r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h,
		);
	};
	const prev = new Map<string, string>();
	const queue: TilePoint[] = [start];
	const seenSet = new Set([key(start.x, start.y)]);
	while (queue.length > 0) {
		const cur = queue.shift();
		if (cur === undefined) break;
		if (cur.x === goal.x && cur.y === goal.y) {
			const path: TilePoint[] = [{ ...cur }];
			let k = key(cur.x, cur.y);
			while (prev.has(k)) {
				const p = prev.get(k) ?? "";
				const [px, py] = p.split(",").map(Number);
				path.push({ x: px ?? 0, y: py ?? 0 });
				k = p;
			}
			return path.reverse();
		}
		for (const [dx, dy] of [
			[1, 0],
			[-1, 0],
			[0, 1],
			[0, -1],
		] as const) {
			const nx = cur.x + dx;
			const ny = cur.y + dy;
			const nk = key(nx, ny);
			if (seenSet.has(nk) || !free(nx, ny)) continue;
			seenSet.add(nk);
			prev.set(nk, key(cur.x, cur.y));
			queue.push({ x: nx, y: ny });
		}
	}
	return undefined;
}
