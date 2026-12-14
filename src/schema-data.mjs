// Generated from schema/archive.json by scripts/build-schema.mjs. Do not edit by hand.
// Run `npm run schema:build` after changing the schema.
export default {
  "version": 3,
  "limits": {
    "flights": 50000,
    "missions": 2000,
    "wishes": 500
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
    "status"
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
      "from": {
        "type": "airport"
      },
      "to": {
        "type": "airport"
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
          "evidence"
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
          "reconcile"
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
          "wish.delete"
        ]
      },
      "ref": {
        "type": "text",
        "max": 200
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
    }
  }
};
