import json
from datetime import datetime, timezone


def log(level, service, message, **fields):
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "level": level,
        "service": service,
        "message": message,
        **fields,
    }
    print(json.dumps(entry), flush=True)

