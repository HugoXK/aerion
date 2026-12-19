// Generated from schema/archive.json by scripts/build-schema.mjs. Do not edit by hand.
// Run `npm run schema:build` after changing the schema.
export default {
  "version": 8,
  "limits": {
    "flights": 50000,
    "missions": 2000,
    "wishes": 500,
    "drafts": 5000,
    "assertions": 20000,
    "artifacts": 2000,
    "changeSets": 2000,
    "memory": 1000,
    "entityFacts": 5000
  },
  "csv": [
    "date",
    "from",
    "to",
    "marketingCarrier",
    "operatingCarrier",
    "flightNumber",
    "aircraftPlanned",
    "aircraftActual",
    "cabin",
    "seat",
    "registration",
    "note",
    "status",
    "departureTime",
    "arrivalTime",
    "arrivalDate",
    "departureZone",
    "arrivalZone"
  ],
  "flight": {
    "required": [
      "id",
      "date",
      "from",
      "to"
    ],
    "identity": [
      "date",
      "from",
      "to",
      "marketingCarrier",
      "flightNumber"
    ],
    "identityFallback": [
      "date",
      "from",
      "to"
    ],
    "conflictFields": [
      "operatingCarrier"
    ],
    "aliases": {
      "airline": "marketingCarrier",
      "aircraft": "aircraftActual",
      "number": "flightNumber"
    },
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "date": {
        "type": "date"
      },
      "status": {
        "type": "enum",
        "values": [
          "flown",
          "scheduled",
          "cancelled",
          "diverted",
          "unknown"
        ],
        "default": "unknown"
      },
      "occurrence": {
        "type": "enum",
        "values": [
          "exists",
          "operated",
          "cancelled",
          "diverted",
          "unknown"
        ]
      },
      "experience": {
        "type": "enum",
        "values": [
          "confirmed_by_traveller",
          "evidenced",
          "unconfirmed",
          "disputed"
        ]
      },
      "from": {
        "type": "airport"
      },
      "to": {
        "type": "airport"
      },
      "departureTime": {
        "type": "time"
      },
      "arrivalTime": {
        "type": "time"
      },
      "arrivalDate": {
        "type": "date"
      },
      "departureZone": {
        "type": "zone",
        "max": 64
      },
      "arrivalZone": {
        "type": "zone",
        "max": 64
      },
      "marketingCarrier": {
        "type": "code",
        "min": 2,
        "max": 3
      },
      "operatingCarrier": {
        "type": "code",
        "min": 2,
        "max": 3
      },
      "flightNumber": {
        "type": "code",
        "min": 2,
        "max": 10
      },
      "aircraftPlanned": {
        "type": "code",
        "min": 2,
        "max": 4
      },
      "aircraftActual": {
        "type": "code",
        "min": 2,
        "max": 4
      },
      "cabin": {
        "type": "enum",
        "values": [
          "F",
          "J",
          "W",
          "Y"
        ]
      },
      "registration": {
        "type": "text",
        "max": 20,
        "private": true
      },
      "seat": {
        "type": "text",
        "max": 8,
        "private": true
      },
      "note": {
        "type": "text",
        "max": 500,
        "private": true
      },
      "source": {
        "type": "source"
      },
      "mergeLog": {
        "type": "array",
        "item": "merge",
        "max": 50
      },
      "revision": {
        "type": "int",
        "min": 1,
        "max": 1000000,
        "default": 1
      },
      "createdAt": {
        "type": "datetime"
      },
      "updatedAt": {
        "type": "datetime"
      }
    }
  },
  "derived": {
    "statusFacts": {
      "flown": {
        "occurrence": "operated",
        "experience": "confirmed_by_traveller"
      },
      "diverted": {
        "occurrence": "diverted",
        "experience": "confirmed_by_traveller"
      },
      "cancelled": {
        "occurrence": "cancelled",
        "experience": "unconfirmed"
      },
      "scheduled": {
        "occurrence": "unknown",
        "experience": "unconfirmed"
      },
      "unknown": {
        "occurrence": "unknown",
        "experience": "unconfirmed"
      }
    }
  },
  "source": {
    "required": [
      "kind"
    ],
    "fields": {
      "kind": {
        "type": "enum",
        "values": [
          "user",
          "import",
          "evidence",
          "agent"
        ]
      },
      "ref": {
        "type": "text",
        "max": 200
      }
    }
  },
  "merge": {
    "required": [
      "at",
      "kind",
      "changed"
    ],
    "fields": {
      "at": {
        "type": "datetime"
      },
      "kind": {
        "type": "enum",
        "values": [
          "user",
          "import",
          "evidence",
          "reconcile",
          "agent"
        ]
      },
      "changed": {
        "type": "stringArray",
        "max": 30
      }
    }
  },
  "mission": {
    "required": [
      "id",
      "title",
      "category",
      "target"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "title": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "category": {
        "type": "enum",
        "values": [
          "airports",
          "airlines",
          "aircraft",
          "flights",
          "airport"
        ]
      },
      "target": {
        "type": "int",
        "min": 1,
        "max": 100000
      },
      "airport": {
        "type": "airport"
      },
      "progress": {
        "type": "int",
        "min": 0,
        "max": 1000000,
        "default": 0
      },
      "status": {
        "type": "enum",
        "values": [
          "active",
          "completed"
        ],
        "default": "active"
      },
      "runs": {
        "type": "array",
        "item": "run",
        "max": 50
      },
      "evidence": {
        "type": "array",
        "item": "evidence",
        "max": 100
      }
    }
  },
  "run": {
    "required": [
      "at",
      "progress",
      "status"
    ],
    "fields": {
      "at": {
        "type": "datetime"
      },
      "progress": {
        "type": "int",
        "min": 0,
        "max": 1000000
      },
      "status": {
        "type": "enum",
        "values": [
          "active",
          "completed"
        ]
      },
      "source": {
        "type": "text",
        "max": 200
      }
    }
  },
  "evidence": {
    "required": [
      "claim",
      "url"
    ],
    "fields": {
      "claim": {
        "type": "text",
        "min": 1,
        "max": 500
      },
      "url": {
        "type": "url"
      },
      "at": {
        "type": "datetime"
      },
      "status": {
        "type": "enum",
        "values": [
          "pending",
          "user-verified",
          "user-supplied"
        ],
        "default": "pending"
      },
      "source": {
        "type": "text",
        "max": 200
      }
    }
  },
  "wish": {
    "required": [
      "id",
      "kind",
      "code",
      "createdAt"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "kind": {
        "type": "enum",
        "values": [
          "aircraft",
          "airline",
          "airport",
          "cabin"
        ]
      },
      "code": {
        "type": "code",
        "min": 1,
        "max": 12
      },
      "note": {
        "type": "text",
        "max": 500
      },
      "createdAt": {
        "type": "datetime"
      }
    }
  },
  "draft": {
    "required": [
      "id"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "status": {
        "type": "enum",
        "values": [
          "draft",
          "needs_input",
          "ready",
          "promoted",
          "discarded"
        ],
        "default": "draft"
      },
      "dateHint": {
        "type": "text",
        "max": 100
      },
      "fromCandidates": {
        "type": "stringArray",
        "max": 10
      },
      "toCandidates": {
        "type": "stringArray",
        "max": 10
      },
      "carrierHints": {
        "type": "stringArray",
        "max": 10
      },
      "typeHints": {
        "type": "stringArray",
        "max": 10
      },
      "flightNumberHint": {
        "type": "text",
        "max": 10
      },
      "operatingCarrierHints": {
        "type": "stringArray",
        "max": 10
      },
      "cabin": {
        "type": "enum",
        "values": [
          "F",
          "J",
          "W",
          "Y"
        ]
      },
      "bookingClass": {
        "type": "text",
        "max": 4
      },
      "seat": {
        "type": "text",
        "max": 8,
        "private": true
      },
      "registration": {
        "type": "text",
        "max": 20,
        "private": true
      },
      "proposedStatus": {
        "type": "enum",
        "values": [
          "flown",
          "scheduled",
          "cancelled",
          "diverted",
          "unknown"
        ]
      },
      "changeSetId": {
        "type": "text",
        "max": 100
      },
      "provenance": {
        "type": "array",
        "item": "draftSpan",
        "max": 40
      },
      "text": {
        "type": "text",
        "max": 2000,
        "private": true
      },
      "artifactIds": {
        "type": "stringArray",
        "max": 20
      },
      "promotedFlightId": {
        "type": "text",
        "max": 100
      },
      "revision": {
        "type": "int",
        "min": 1,
        "max": 1000000,
        "default": 1
      },
      "createdAt": {
        "type": "datetime"
      },
      "updatedAt": {
        "type": "datetime"
      }
    }
  },
  "draftSpan": {
    "required": [
      "field",
      "artifactId",
      "start",
      "end"
    ],
    "fields": {
      "field": {
        "type": "text",
        "min": 1,
        "max": 50
      },
      "value": {
        "type": "text",
        "max": 500
      },
      "artifactId": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "start": {
        "type": "int",
        "min": 0,
        "max": 100000
      },
      "end": {
        "type": "int",
        "min": 0,
        "max": 100000
      },
      "quote": {
        "type": "text",
        "max": 200
      }
    }
  },
  "assertion": {
    "required": [
      "id",
      "subject",
      "field",
      "value",
      "verdict"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "subject": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "field": {
        "type": "text",
        "min": 1,
        "max": 50
      },
      "value": {
        "type": "text",
        "max": 500
      },
      "verdict": {
        "type": "enum",
        "values": [
          "user_confirmed",
          "source_verified",
          "historical",
          "inferred",
          "unsupported",
          "stale",
          "conflicted",
          "unknown"
        ]
      },
      "source": {
        "type": "source"
      },
      "evidenceIds": {
        "type": "stringArray",
        "max": 20
      },
      "retrievedAt": {
        "type": "datetime"
      },
      "observedAt": {
        "type": "datetime"
      },
      "excerpt": {
        "type": "text",
        "max": 500
      },
      "contentSha256": {
        "type": "sha256"
      },
      "supersedes": {
        "type": "text",
        "max": 100
      }
    }
  },
  "artifact": {
    "required": [
      "id",
      "kind",
      "receivedAt"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "kind": {
        "type": "enum",
        "values": [
          "image",
          "barcode",
          "pdf",
          "text",
          "audio",
          "email",
          "file",
          "link"
        ]
      },
      "origin": {
        "type": "text",
        "max": 500
      },
      "receivedAt": {
        "type": "datetime"
      },
      "contentSha256": {
        "type": "sha256"
      },
      "bytes": {
        "type": "int",
        "min": 0,
        "max": 100000000
      },
      "retention": {
        "type": "enum",
        "values": [
          "session",
          "device",
          "workspace"
        ],
        "default": "device"
      },
      "note": {
        "type": "text",
        "max": 500,
        "private": true
      }
    }
  },
  "changeSet": {
    "required": [
      "id",
      "author",
      "status",
      "idempotencyKey",
      "createdAt",
      "items"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "author": {
        "type": "enum",
        "values": [
          "traveller",
          "import",
          "agent"
        ]
      },
      "status": {
        "type": "enum",
        "values": [
          "proposed",
          "approved",
          "rejected",
          "applied",
          "conflicted"
        ],
        "default": "proposed"
      },
      "idempotencyKey": {
        "type": "text",
        "min": 16,
        "max": 128
      },
      "source": {
        "type": "source"
      },
      "note": {
        "type": "text",
        "max": 500,
        "private": true
      },
      "items": {
        "type": "array",
        "item": "changeItem",
        "max": 50000
      },
      "conflicts": {
        "type": "array",
        "item": "changeConflict",
        "max": 2000
      },
      "createdAt": {
        "type": "datetime"
      },
      "updatedAt": {
        "type": "datetime"
      },
      "resolvedAt": {
        "type": "datetime"
      }
    }
  },
  "changeItem": {
    "required": [
      "changes"
    ],
    "fields": {
      "legId": {
        "type": "text",
        "max": 100
      },
      "draftId": {
        "type": "text",
        "max": 100
      },
      "base": {
        "type": "int",
        "min": 1,
        "max": 1000000
      },
      "status": {
        "type": "enum",
        "values": [
          "proposed",
          "rejected"
        ],
        "default": "proposed"
      },
      "changes": {
        "type": "array",
        "item": "fieldChange",
        "max": 30
      },
      "evidenceIds": {
        "type": "stringArray",
        "max": 20
      },
      "row": {
        "type": "int",
        "min": 1,
        "max": 1000000
      }
    }
  },
  "fieldChange": {
    "required": [
      "field"
    ],
    "fields": {
      "field": {
        "type": "text",
        "min": 1,
        "max": 50
      },
      "from": {
        "type": "text",
        "max": 500
      },
      "to": {
        "type": "text",
        "max": 500
      },
      "edited": {
        "type": "boolean"
      }
    }
  },
  "changeConflict": {
    "required": [
      "item",
      "reason"
    ],
    "fields": {
      "item": {
        "type": "int",
        "min": 0,
        "max": 49999
      },
      "reason": {
        "type": "enum",
        "values": [
          "stale_revision",
          "leg_missing",
          "leg_exists",
          "invalid"
        ]
      },
      "legId": {
        "type": "text",
        "max": 100
      },
      "revision": {
        "type": "int",
        "min": 1,
        "max": 1000000
      },
      "detail": {
        "type": "text",
        "max": 500
      }
    }
  },
  "agentResult": {
    "required": [
      "version",
      "generated",
      "candidates",
      "steps",
      "unknown",
      "next"
    ],
    "fields": {
      "version": {
        "type": "int",
        "min": 1,
        "max": 100
      },
      "generated": {
        "type": "datetime"
      },
      "candidates": {
        "type": "array",
        "item": "candidate",
        "max": 100
      },
      "steps": {
        "type": "array",
        "item": "step",
        "max": 100
      },
      "unknown": {
        "type": "stringArray",
        "max": 100
      },
      "next": {
        "type": "stringArray",
        "max": 100
      },
      "source": {
        "type": "object"
      },
      "requestHash": {
        "type": "text",
        "min": 16,
        "max": 128
      }
    }
  },
  "candidate": {
    "required": [
      "code",
      "name"
    ],
    "fields": {
      "code": {
        "type": "text",
        "min": 1,
        "max": 12
      },
      "name": {
        "type": "text",
        "min": 1,
        "max": 200
      },
      "country": {
        "type": "text",
        "max": 100
      },
      "origin": {
        "type": "text",
        "max": 12
      },
      "km": {
        "type": "int",
        "min": 0,
        "max": 50000
      },
      "reason": {
        "type": "text",
        "max": 500
      },
      "aircraft": {
        "type": "text",
        "max": 100
      },
      "schedule": {
        "type": "text",
        "max": 100
      },
      "price": {
        "type": "text",
        "max": 100
      }
    }
  },
  "step": {
    "required": [
      "tool",
      "outcome"
    ],
    "fields": {
      "tool": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "outcome": {
        "type": "text",
        "min": 1,
        "max": 500
      }
    }
  },
  "audit": {
    "required": [
      "at",
      "kind"
    ],
    "fields": {
      "at": {
        "type": "datetime"
      },
      "kind": {
        "type": "enum",
        "values": [
          "ledger.add",
          "ledger.update",
          "ledger.delete",
          "ledger.import",
          "mission.add",
          "mission.update",
          "mission.delete",
          "wish.add",
          "wish.delete",
          "draft.add",
          "draft.update",
          "draft.delete",
          "artifact.add",
          "artifact.delete",
          "change.propose",
          "change.approve",
          "change.reject",
          "change.conflict",
          "change.rebase",
          "change.clear",
          "change.exclude",
          "change.include",
          "change.edit"
        ]
      },
      "ref": {
        "type": "text",
        "max": 200
      }
    }
  },
  "settings": {
    "required": [],
    "fields": {
      "firstRunDismissedAt": {
        "type": "datetime"
      }
    }
  },
  "memory": {
    "required": [
      "id",
      "kind",
      "value",
      "source",
      "updatedAt"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "kind": {
        "type": "enum",
        "values": [
          "home_airport",
          "positioning_range",
          "cabin_preference",
          "seat_preference",
          "alliance_preference",
          "carrier_preference",
          "experienced_type",
          "wished_type",
          "experienced_cabin",
          "wished_cabin",
          "budget",
          "holiday",
          "connection_time",
          "tradeoff",
          "research_history"
        ]
      },
      "value": {
        "type": "text",
        "min": 1,
        "max": 500
      },
      "number": {
        "type": "int",
        "min": 0,
        "max": 1000000
      },
      "adopted": {
        "type": "boolean"
      },
      "scope": {
        "type": "enum",
        "values": [
          "permanent",
          "trip"
        ],
        "default": "permanent"
      },
      "source": {
        "type": "source"
      },
      "createdAt": {
        "type": "datetime"
      },
      "updatedAt": {
        "type": "datetime"
      }
    }
  },
  "entityFact": {
    "required": [
      "id",
      "kind",
      "entity",
      "field",
      "value",
      "validFrom",
      "source"
    ],
    "fields": {
      "id": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "kind": {
        "type": "enum",
        "values": [
          "airline",
          "aircraft",
          "airport",
          "route",
          "milestone"
        ]
      },
      "entity": {
        "type": "text",
        "min": 1,
        "max": 100
      },
      "field": {
        "type": "text",
        "min": 1,
        "max": 60
      },
      "value": {
        "type": "text",
        "min": 1,
        "max": 500
      },
      "validFrom": {
        "type": "date"
      },
      "validTo": {
        "type": "date"
      },
      "source": {
        "type": "source"
      },
      "basis": {
        "type": "text",
        "max": 500
      },
      "recordedAt": {
        "type": "datetime"
      }
    }
  },
  "archive": {
    "required": [
      "version",
      "flights",
      "missions"
    ],
    "fields": {
      "version": {
        "type": "int",
        "min": 1,
        "max": 1000000
      },
      "flights": {
        "type": "array"
      },
      "missions": {
        "type": "array"
      },
      "wishes": {
        "type": "array",
        "item": "wish",
        "max": 500
      },
      "audit": {
        "type": "array",
        "item": "audit",
        "max": 1000
      },
      "drafts": {
        "type": "array",
        "item": "draft",
        "max": 5000
      },
      "assertions": {
        "type": "array",
        "item": "assertion",
        "max": 20000
      },
      "artifacts": {
        "type": "array",
        "item": "artifact",
        "max": 2000
      },
      "changeSets": {
        "type": "array",
        "item": "changeSet",
        "max": 2000
      },
      "memory": {
        "type": "array",
        "item": "memory",
        "max": 1000
      },
      "entityFacts": {
        "type": "array",
        "item": "entityFact",
        "max": 5000
      },
      "settings": {
        "type": "object"
      }
    }
  },
  "migrations": {
    "1": {
      "up": [
        {
          "op": "copy",
          "from": "airline",
          "to": "operatingCarrier"
        },
        {
          "op": "rename",
          "from": "airline",
          "to": "marketingCarrier"
        },
        {
          "op": "rename",
          "from": "aircraft",
          "to": "aircraftActual"
        },
        {
          "op": "rename",
          "from": "number",
          "to": "flightNumber"
        },
        {
          "op": "statusFromDate"
        },
        {
          "op": "source",
          "kind": "import",
          "ref": "migration:v1->v2"
        },
        {
          "op": "default",
          "values": {
            "revision": 1
          }
        }
      ],
      "down": [
        {
          "op": "rename",
          "from": "marketingCarrier",
          "to": "airline"
        },
        {
          "op": "rename",
          "from": "aircraftActual",
          "to": "aircraft"
        },
        {
          "op": "rename",
          "from": "flightNumber",
          "to": "number"
        },
        {
          "op": "drop",
          "keys": [
            "operatingCarrier",
            "aircraftPlanned",
            "cabin",
            "seat",
            "source",
            "mergeLog",
            "status",
            "revision",
            "createdAt",
            "updatedAt"
          ]
        }
      ]
    },
    "2": {
      "up": [
        {
          "op": "archiveDefault",
          "values": {
            "wishes": []
          }
        }
      ],
      "down": [
        {
          "op": "archiveDrop",
          "keys": [
            "wishes"
          ]
        }
      ]
    },
    "3": {
      "up": [
        {
          "op": "archiveDefault",
          "values": {
            "drafts": [],
            "assertions": [],
            "artifacts": []
          }
        },
        {
          "op": "factsFromStatus"
        }
      ],
      "down": [
        {
          "op": "drop",
          "keys": [
            "occurrence",
            "experience"
          ]
        },
        {
          "op": "archiveDrop",
          "keys": [
            "drafts",
            "assertions",
            "artifacts"
          ]
        }
      ]
    },
    "4": {
      "up": [
        {
          "op": "archiveDefault",
          "values": {
            "changeSets": []
          }
        }
      ],
      "down": [
        {
          "op": "archiveDrop",
          "keys": [
            "changeSets"
          ]
        }
      ]
    },
    "5": {
      "up": [],
      "down": [
        {
          "op": "collectionDrop",
          "collection": "drafts",
          "keys": [
            "operatingCarrierHints",
            "cabin",
            "bookingClass",
            "seat",
            "registration",
            "proposedStatus",
            "changeSetId",
            "provenance"
          ]
        },
        {
          "op": "archiveDrop",
          "keys": [
            "settings"
          ]
        }
      ]
    },
    "6": {
      "up": [],
      "down": [
        {
          "op": "drop",
          "keys": [
            "departureTime",
            "arrivalTime",
            "arrivalDate",
            "departureZone",
            "arrivalZone"
          ]
        }
      ]
    },
    "7": {
      "up": [
        {
          "op": "archiveDefault",
          "values": {
            "memory": [],
            "entityFacts": []
          }
        }
      ],
      "down": [
        {
          "op": "archiveDrop",
          "keys": [
            "memory",
            "entityFacts"
          ]
        }
      ]
    }
  }
};
