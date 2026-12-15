"""FlowMedIQ billing integration. Only the signed-in Suite's Admin settles credits."""
import http.client
import json
import logging
import os
import threading
import time
from urllib.parse import urlsplit

from flask import g, has_request_context

log = logging.getLogger(__name__)
CATALOG = {'hair-studio-360': [{'slug': 'hair_generation',
                      'label': 'Generate a style',
                      'basis': 'estimate',
                      'usd': 0.137},
                     {'slug': 'turntable_view',
                      'label': 'Generate one rotation view',
                      'basis': 'estimate',
                      'usd': 0.137},
                     {'slug': 'voice_command',
                      'label': 'Interpret a voice command',
                      'basis': 'estimate',
                      'usd': 0.001},
                     {'slug': 'voice_tts',
                      'label': 'Read text aloud',
                      'basis': 'length',
                      'usd': 0.015}]}
APP_SLUG = next(iter(CATALOG))
ADMIN = os.getenv('ADMIN_URL', 'https://admin.flowgeniq.io').rstrip('/')


def _key(slug):
    return os.getenv('APP_KEY', '')


def _call(slug, endpoint, body):
    """Allow no redirects. Never log the app key, patient data, bearer or grant."""
    key = _key(slug)
    if slug not in CATALOG or not key:
        raise ValueError('Missing app key')
    host = urlsplit(ADMIN)
    if host.scheme != 'https' or not host.hostname or host.username or host.password:
        raise ValueError('Invalid Suite Admin origin')
    conn = http.client.HTTPSConnection(host.hostname, port=host.port, timeout=5)
    try:
        conn.request('POST', '/api/' + endpoint, body=json.dumps(body).encode(),
                     headers={'Content-Type': 'application/json', 'X-App-Key': key})
        res = conn.getresponse()
        if res.status == 402:
            raise InsufficientCredits()
        if res.status != 200:
            raise ValueError('Admin declined request')
        data = json.loads(res.read(65537))
        if not isinstance(data, dict) or data.get('success') is not True or data.get('app_slug', slug) != slug:
            raise ValueError('Invalid Suite response')
        return data
    finally:
        conn.close()


class InsufficientCredits(Exception):
    pass


def actions(slug):
    result = []
    for row in CATALOG[slug]:
        entry = dict(row)
        name = entry.pop('env', None)
        if name:
            entry['slug'] = os.getenv(name) or entry['slug']
        result.append(entry)
    return result


def report_actions(slug):
    items = actions(slug)
    receipt = _call(slug, 'apps/' + slug + '/billing-catalog', {'actions': items})
    if receipt.get('reported') != len(items):
        raise ValueError('Incomplete billing inventory')


def install(app):
    """Publish after worker start, including empty catalogs. Retry on later traffic."""
    from fm_guide import install as install_guide
    install_guide(app, APP_SLUG, CATALOG, admin=ADMIN)
    lock = threading.Lock()
    due = {slug: 0 for slug in CATALOG}
    def sync(slugs):
        for slug in slugs:
            try:
                report_actions(slug)
            except Exception:
                log.warning('Billing inventory pending for %s', slug)
                delay = 300
            else:
                delay = 21600
            with lock:
                due[slug] = time.monotonic() + delay

    @app.before_request
    def publish_billing_inventory():
        if app.testing:
            return
        with lock:
            now = time.monotonic()
            pending = [s for s in due if now >= due[s] and _key(s)]
            if not pending:
                return
            for slug in pending:
                due[slug] = now + 300
        threading.Thread(target=sync, args=(pending,), daemon=True).start()


def quote(action, raw=None, *, units=None):
    """Cache within one request only. None means no override for an amount-based action."""
    data = {'action': action}
    if raw is None:
        data['use_configured_rate'] = True
    else:
        data['raw_cost_usd'] = raw
    if units is not None:
        data['billing_units'] = units
    cache = g.setdefault('_flowmediq_quotes', {}) if has_request_context() else {}
    key = (action, raw, units)
    if key not in cache:
        result = _call(APP_SLUG, 'credits/estimate', data)
        if raw is None and result.get('configured_rate') is False:
            cache[key] = None
        else:
            credits = result.get('credits')
            if type(credits) is not int or credits < 0:
                raise ValueError('Invalid Suite estimate')
            cache[key] = credits
    return cache[key]


def estimate(action, fallback, raw=None, *, units=None):
    """Keep existing offline display behavior. Admin is authoritative for every debit."""
    if not _key(APP_SLUG):
        return fallback
    try:
        value = quote(action, raw, units=units)
    except (OSError, ValueError, TypeError, http.client.HTTPException, InsufficientCredits):
        log.warning('Suite quote unavailable for %s', action)
        return fallback
    return fallback if value is None else value
