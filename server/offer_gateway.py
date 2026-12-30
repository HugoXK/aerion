"""Provider-neutral offer adapter over the aviation tool contract.

Author: HugoXK. Python standard library only.

The product ships no offer provider. This gateway talks only through
`search_flight_offers` and `reprice_offer` in the aviation tool registry, so the
same code serves a fixture provider in tests and a future approved provider
without inventing a price, a provider or an expiry. A search answer is never
shown as available: every quote is re-priced first, carries its source,
retrieved-at and expiry, and an expired quote is not available.
"""
import datetime as dt
import time


OFFER_TOOLS = ("search_flight_offers", "reprice_offer")


def _timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=dt.timezone.utc)
    return moment.timestamp()


def _provenance(result):
    """A price without a source and retrieval moment is refused, not repaired."""
    source = result.get("provider") or (result.get("evidence") or {}).get("source")
    retrieved = (result.get("evidence") or {}).get("at") or (result.get("trace") or {}).get("retrievedAt")
    if not isinstance(source, str) or not source or not isinstance(retrieved, str) or not retrieved:
        return None
    return {"source": source, "retrievedAt": retrieved,
            "url": (result.get("evidence") or {}).get("url"),
            "artifactId": (result.get("artifact") or {}).get("id")}


class OfferGateway:
    """The only offer entry point; a registry with no provider answers cleanly."""

    def __init__(self, registry, clock=time.time):
        self.registry = registry
        self.clock = clock

    def status(self):
        providers = self.registry.providers()
        described = self.registry.describe()
        implementing = sorted({provider
                               for row in described.get("tools") or []
                               if row.get("id") in OFFER_TOOLS
                               for provider in (row.get("providers") or [])})
        if not providers:
            return {"configured": False, "providers": [], "offers": False,
                    "reason": "no offer provider configured"}
        return {"configured": bool(implementing), "providers": providers,
                "offers": bool(implementing),
                "reason": None if implementing else "no configured provider implements flight offers"}

    def search(self, goal, workspace, traveller, task=None, budget=None, run_id=None):
        """Search offers without presenting any as available or re-priced."""
        if not isinstance(goal, dict):
            return {"status": "invalid_input", "offers": [], "reason": "the goal must be an object"}
        origin = goal.get("origin")
        destination = goal.get("destination")
        if not destination:
            return {"status": "invalid_input", "offers": [], "reason": "offer search needs origin and destination"}
        payload = {
            "origin": origin, "destination": destination,
            "dateFrom": goal.get("dateFrom"), "dateTo": goal.get("dateTo"),
        }
        if goal.get("cabin") is not None:
            payload["cabin"] = goal["cabin"]
        answer = self.registry.call("search_flight_offers", payload, workspace, traveller,
                                    task=task, budget=budget, run_id=run_id)
        if answer.get("status") != "ok":
            return {"status": answer.get("status"), "offers": [],
                    "reason": (answer.get("error") or {}).get("message") or answer.get("status"),
                    "details": answer.get("error") or {}}
        provenance = _provenance(answer)
        if provenance is None:
            return {"status": "invalid_output", "offers": [],
                    "reason": "the provider answer carries no source and retrieved-at"}
        offers = []
        for row in (answer.get("data") or {}).get("offers") or []:
            offer = dict(row)
            offer.update({
                "source": provenance["source"], "retrievedAt": provenance["retrievedAt"],
                "expiresAt": row.get("validUntil"), "available": False,
                "repriceRequired": True, "evidence": provenance,
                "origin": payload["origin"], "destination": payload["destination"],
                "dateFrom": payload["dateFrom"], "dateTo": payload["dateTo"],
            })
            offers.append(offer)
        return {"status": "ok", "provider": answer.get("provider"), "offers": offers,
                "evidence": provenance, "cached": bool(answer.get("cached"))}

    def reprice(self, offer, workspace, traveller, task=None, budget=None, run_id=None):
        """Re-check one offer before it is shown as available."""
        offer_id = offer.get("offerId") if isinstance(offer, dict) else None
        if not isinstance(offer_id, str) or not offer_id:
            return {"status": "invalid_input", "available": False,
                    "reason": "reprice needs an offerId"}
        answer = self.registry.call("reprice_offer", {"offerId": offer_id}, workspace, traveller,
                                    task=task, budget=budget, run_id=run_id)
        if answer.get("status") != "ok":
            return {"status": answer.get("status"), "offerId": offer_id, "available": False,
                    "reason": (answer.get("error") or {}).get("message") or answer.get("status"),
                    "details": answer.get("error") or {}}
        provenance = _provenance(answer)
        if provenance is None:
            return {"status": "invalid_output", "offerId": offer_id, "available": False,
                    "reason": "the re-price answer carries no source and retrieved-at"}
        data = answer.get("data") or {}
        valid_until = data.get("validUntil")
        expires_at = _timestamp(valid_until)
        now = float(self.clock())
        expired = expires_at is None or expires_at <= now
        still = data.get("stillAvailable") is True
        available = still and not expired
        previous = {"amount": offer.get("amount"), "currency": offer.get("currency")}
        result = {
            "status": "ok" if available else ("expired" if expired else "unavailable"),
            "offerId": data.get("offerId") or offer_id,
            "amount": data.get("amount"), "currency": data.get("currency"),
            "validUntil": valid_until, "expiresAt": valid_until,
            "stillAvailable": still, "available": available,
            "source": provenance["source"], "retrievedAt": provenance["retrievedAt"],
            "evidence": provenance, "priceChanged": (previous["amount"] != data.get("amount")
                                                     or previous["currency"] != data.get("currency")),
            "previous": previous,
            "reason": None if available else ("the offer is past its expiry" if expired
                                              else "the provider says the offer is no longer available"),
            "origin": offer.get("origin"), "destination": offer.get("destination"),
            "cabin": offer.get("cabin"),
        }
        return result

    def search_and_revalidate(self, goal, workspace, traveller, task=None, budget=None, run_id=None):
        """Search, re-price every offer, and return only fully evidenced quotes."""
        found = self.search(goal, workspace, traveller, task=task, budget=budget, run_id=run_id)
        if found.get("status") != "ok":
            return found
        quotes = [self.reprice(offer, workspace, traveller, task=task, budget=budget, run_id=run_id)
                  for offer in found["offers"]]
        return {"status": "ok", "provider": found.get("provider"), "offers": quotes,
                "evidence": found.get("evidence")}
