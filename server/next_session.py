"""Bind opt-in API calls to the workspace and session that rendered a page.

These headers are not credentials. Authentication and role checks still run.
Legacy callers with neither header retain their existing behaviour.
"""
def binding_matches(headers, principal):
    workspace = headers.get('X-Aerion-Workspace')
    session = headers.get('X-Aerion-Session')
    if workspace is None and session is None:
        return True
    if not workspace or not session or principal is None:
        return False
    return (workspace == principal['workspace']['id'] and
            session == principal['session']['id'])
