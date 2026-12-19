import type { Principal } from "@hobo/identity-core";
import type {
	ConfirmRequest,
	ReservationCapability,
	ReservationLedger,
} from "../src/dispatcher.js";

const authority = {
	subject: "spiffe://dispatch.example/agent",
	tenant: "tenant-a",
	namespace: "hobo-dispatch",
	scope: [],
	expiresAt: "2099-01-01T00:00:00.000Z",
};

// @ts-expect-error
export const forgedReservation: ReservationCapability = {
	authority,
	reservationId: "r-1",
};

// @ts-expect-error
export const forgedPrincipal: Principal = { authority };

export function confirmByIdAlone(ledger: ReservationLedger) {
	// @ts-expect-error
	return ledger.confirm({ reservationId: "r-1" });
}

export function confirmWithoutPrincipal(
	ledger: ReservationLedger,
	reservation: ReservationCapability,
) {
	// @ts-expect-error
	return ledger.confirm({ reservation, now: "2026-06-27T00:00:00.000Z" });
}

export function releaseWithoutCapability(
	ledger: ReservationLedger,
	principal: Principal,
) {
	// @ts-expect-error
	return ledger.release({ principal, now: "2026-06-27T00:00:00.000Z" });
}

export function reserveWithoutPrincipal(ledger: ReservationLedger) {
	// @ts-expect-error
	return ledger.reserve({
		providerId: "p1",
		dimension: "runner.minutes",
		reservationId: "r-1",
		expectedSeq: 0,
		now: "2026-06-27T00:00:00.000Z",
	});
}

export function boundConfirm(
	ledger: ReservationLedger,
	request: ConfirmRequest,
) {
	return ledger.confirm(request);
}
