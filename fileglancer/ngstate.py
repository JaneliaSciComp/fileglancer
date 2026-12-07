"""Read and rewrite Fileglancer Data Link references inside Neuroglancer
layer sources.

A Data Link URL is ``{external_proxy_url}/{sharing_key}/{quote_url_prefix(url_prefix)}``
(see ``_convert_proxied_path`` in server.py). NG layer ``source`` values are a
string, a ``{"url": ...}`` dict, or a list of either; URLs may carry a
``zarr://``-style scheme prefix and a ``|zarr2:``-style pipeline suffix.
"""
import os
import re
from typing import Any, Iterable, Iterator, Optional, Tuple
from urllib.parse import quote, unquote

_SCHEME_PREFIX = re.compile(r'^[a-z0-9+.-]+://(?=https?://)', re.IGNORECASE)
# A segment ends at a path separator, the NG pipeline separator, a query,
# a fragment, or the end of the URL — so "/K/img.zarr" never matches "/K/img.zarr2".
_SEGMENT_END = r'(?=[/|?#]|$)'


def _iter_source_urls(source: Any) -> Iterator[str]:
    if isinstance(source, str):
        yield source
    elif isinstance(source, dict):
        url = source.get('url')
        if isinstance(url, str):
            yield url
    elif isinstance(source, list):
        for item in source:
            yield from _iter_source_urls(item)


def _sharing_key_from_url(url: str, proxy_url: str) -> Optional[str]:
    base = _SCHEME_PREFIX.sub('', url.split('|', 1)[0])
    prefix = proxy_url.rstrip('/') + '/'
    if not base.startswith(prefix):
        return None
    return base[len(prefix):].split('/', 1)[0] or None


def layer_sharing_key(layer: dict, proxy_url: str) -> Optional[str]:
    """The Data Link sharing key of the first proxied source in `layer`."""
    for url in _iter_source_urls(layer.get('source')):
        key = _sharing_key_from_url(url, proxy_url)
        if key:
            return key
    return None


def bucket_source(layer: dict, buckets: Iterable[Tuple[str, str, str]]) -> Optional[Tuple[str, str]]:
    """(fsp_name, path) of the first source in `layer` served straight from one
    of `buckets`, given as (fsp_name, public base URL, path the URL serves)
    triples; None if none is. A bucket layer has no Data Link, so its source
    URL is the only identity."""
    roots = sorted(((name, root.rstrip('/'), prefix.strip('/')) for name, root, prefix in buckets),
                   key=lambda r: -len(r[1]))
    for url in _iter_source_urls(layer.get('source')):
        base = re.split(r'[|?#]', _SCHEME_PREFIX.sub('', url), maxsplit=1)[0]
        for name, root, prefix in roots:
            if base == root or base.startswith(root + '/'):
                rest = unquote(base[len(root):]).strip('/')
                return name, '/'.join(p for p in (prefix, rest) if p)
    return None


def quote_url_prefix(url_prefix: str) -> str:
    """`url_prefix` as it appears in a Data Link URL. A stored prefix may
    already be percent-encoded, so decode first to encode exactly once."""
    return quote(unquote(url_prefix), safe='/')


def data_link_segment(sharing_key: str, url_prefix: str) -> str:
    return f"/{sharing_key}/{quote_url_prefix(url_prefix)}"


def _segment_pattern(segment: str) -> re.Pattern:
    # Links saved before prefixes were encoded once carry %25XX for %XX.
    return re.compile(re.escape(segment).replace('%', '%(?:25)?') + _SEGMENT_END)


def layer_uses_segment(layer: dict, segment: str) -> bool:
    pattern = _segment_pattern(segment)
    return any(pattern.search(url) for url in _iter_source_urls(layer.get('source')))


def rewrite_layer_segment(layer: dict, old_segment: str, new_segment: str) -> dict:
    """Copy of `layer` with every source's `old_segment` replaced."""
    pattern = _segment_pattern(old_segment)

    def fix(source: Any) -> Any:
        if isinstance(source, str):
            return pattern.sub(lambda _m: new_segment, source)
        if isinstance(source, dict) and isinstance(source.get('url'), str):
            return {**source, 'url': fix(source['url'])}
        if isinstance(source, list):
            return [fix(item) for item in source]
        return source

    out = dict(layer)
    if 'source' in out:
        out['source'] = fix(out['source'])
    return out


def default_url_prefix(fsp_name: str, path: str) -> str:
    """The url_prefix create_proxied_path picks when none is given."""
    return quote(os.path.basename(path) or fsp_name, safe='/')
