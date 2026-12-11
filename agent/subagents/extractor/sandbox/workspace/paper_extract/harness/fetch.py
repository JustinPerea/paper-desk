#!/usr/bin/env python3
"""Stage 1: ingest a paper from an arXiv ID/URL, a direct PDF URL (or landing page), or a local PDF file into <out>/raw.

Saves:
  - metadata.json (arXiv API + OAI-PMH licence for arXiv inputs; PDF/page-1 metadata for non-arXiv PDFs)
  - paper.pdf
  - source.tar.gz + src/ (arXiv papers with TeX source; otherwise marker no_tex_source)

Existing files are kept (idempotent).
usage: fetch.py <arxiv_id | url | local.pdf> <paper_dir>
       fetch.py --resolve-slug <arxiv_id | url | local.pdf>
"""
import gzip
import hashlib
import html as html_mod
import io
import ipaddress
import json
import os
import pathlib
import re
import shutil
import socket
import sys
import tarfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

import paper_pdf

UA = {"User-Agent": "paper-extract-harness/0.2 (research use; mailto:paper-extract@users.noreply.github.com)"}
MAX_FETCH_BYTES = 150 * 1024 * 1024        # 150 MiB cap for PDF / source archives
MAX_META_BYTES = 15 * 1024 * 1024          # 15 MiB cap for HTML / JSON / XML
MAX_TAR_MEMBERS = 5000
MAX_TAR_TOTAL_BYTES = 512 * 1024 * 1024    # 512 MiB cap for unpacked source trees
MAX_TAR_FILE_BYTES = 100 * 1024 * 1024
MAX_GZIP_BYTES = 50 * 1024 * 1024
MAX_REDIRECTS = 10

ARXIV_ID_RE = re.compile(
    r"^(?:arXiv:|doi:10\.48550/arXiv\.)?(?P<id>(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?)$",
    re.I,
)
ARXIV_URL_RE = re.compile(
    r"^https?://(?:(?:www\.)?arxiv\.org/(?:abs|pdf|html|src)/"
    r"|ar5iv\.labs\.arxiv\.org/(?:abs|html|pdf)/"
    r"|(?:www\.)?alphaxiv\.org/(?:abs|overview|pdf)/"
    r"|(?:www\.)?huggingface\.co/papers/"
    r"|(?:dx\.)?doi\.org/10\.48550/arXiv\.)"
    r"(?P<id>(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?)(?:\.pdf)?(?:\?.*|#.*)?$",
    re.I,
)


def _validate_public_url(url):
    """Ensure url is http(s) and every resolved IP is globally routable (blocks file://, loopback, private, link-local)."""
    u = urllib.parse.urlparse(url)
    if u.scheme.lower() not in ("http", "https"):
        raise ValueError(f"disallowed URL scheme {u.scheme!r} in {url!r}")
    host = u.hostname
    if not host:
        raise ValueError(f"URL missing host: {url!r}")
    if host.lower() in ("localhost",) or host.lower().endswith((".local", ".internal")):
        raise ValueError(f"disallowed local host {host!r}")
    try:
        ip_lit = ipaddress.ip_address(host)
    except ValueError:
        ip_lit = None
    if ip_lit is not None:
        if not ip_lit.is_global:
            raise ValueError(f"disallowed non-public IP {ip_lit}")
        return
    try:
        infos = socket.getaddrinfo(host, u.port or (443 if u.scheme.lower() == "https" else 80), type=socket.SOCK_STREAM)
    except socket.gaierror as ex:
        raise urllib.error.URLError(ex) from ex
    if not infos:
        raise ValueError(f"could not resolve host {host!r}")
    for _, _, _, _, sockaddr in infos:
        ip = ipaddress.ip_address(sockaddr[0])
        if not ip.is_global:
            raise ValueError(f"host {host!r} resolved to non-public IP {ip}")


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    max_redirections = MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, newurl)
        _validate_public_url(target)
        return super().redirect_request(req, fp, code, msg, headers, target)


_SAFE_OPENER = urllib.request.build_opener(
    urllib.request.HTTPHandler(),
    urllib.request.HTTPSHandler(),
    _SafeRedirectHandler(),
)


def get(url, max_bytes=MAX_FETCH_BYTES, timeout=60):
    _validate_public_url(url)
    req = urllib.request.Request(url, headers=UA)
    with _SAFE_OPENER.open(req, timeout=timeout) as r:
        cl = r.headers.get("Content-Length")
        if cl and cl.isdigit() and int(cl) > max_bytes:
            raise ValueError(f"response from {url} exceeds {max_bytes} bytes ({cl})")
        chunks, total = [], 0
        while True:
            chunk = r.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"response from {url} exceeded {max_bytes} byte limit")
            chunks.append(chunk)
        return b"".join(chunks), r.headers.get("Content-Type", ""), r.geturl()


def slugify(text, fallback="paper"):
    s = re.sub(r"[^a-zA-Z0-9._-]+", "-", text.strip()).strip("-._")
    return s[:64] or fallback


def resolve_input(spec):
    """Classify an input spec into {kind: 'arxiv'|'local'|'url', slug, ...}."""
    s = str(spec).strip()
    m = ARXIV_URL_RE.match(s)
    if m:
        aid = m.group("id")
        base_id = re.sub(r"v\d+$", "", aid)
        return {"kind": "arxiv", "id": aid, "base_id": base_id, "slug": aid.replace("/", "_")}
    m = ARXIV_ID_RE.match(s)
    if m:
        aid = m.group("id")
        base_id = re.sub(r"v\d+$", "", aid)
        return {"kind": "arxiv", "id": aid, "base_id": base_id, "slug": aid.replace("/", "_")}
    p = pathlib.Path(s).expanduser()
    if p.exists() and p.is_file():
        rp = p.resolve()
        h = hashlib.sha1(str(rp).encode()).hexdigest()[:6]
        slug = slugify(rp.stem, fallback=f"local-{h}")
        return {"kind": "local", "path": str(rp), "slug": slug}
    if re.match(r"^doi:\s*10\.\d{4,9}/\S+$", s, re.I):
        doi = re.sub(r"^doi:\s*", "", s, flags=re.I).strip()
        return {"kind": "url", "url": f"https://doi.org/{doi}", "slug": slugify(doi)}
    if re.match(r"^https?://", s, re.I):
        u = urllib.parse.urlparse(s)
        stem = pathlib.Path(urllib.parse.unquote(u.path)).stem
        if not stem or stem.lower() in ("pdf", "download", "paper", "document", "view"):
            qs = urllib.parse.parse_qs(u.query)
            q_id = next((v[0] for k in ("id", "pdf", "paper", "doc") if (v := qs.get(k))), None)
            stem = q_id or slugify(u.netloc + "-" + hashlib.sha1(s.encode()).hexdigest()[:8])
        slug = slugify(stem, fallback="url-" + hashlib.sha1(s.encode()).hexdigest()[:8])
        return {"kind": "url", "url": s, "slug": slug}
    raise SystemExit(f"fetch.py: cannot interpret input {spec!r} as an arXiv ID, URL, or existing local PDF")


def _extract_pdf_metadata(pdf_path, slug, source_type, extra=None):
    import pymupdf

    with pymupdf.open(pdf_path) as doc:
        info = doc.metadata or {}
        title = (info.get("title") or "").strip()
        if (not title or title.lower().endswith(".pdf") or title.lower() in ("untitled", "document")) and len(doc) > 0:
            # Heuristic: largest-font lines in the top 45% of page 1
            p0 = doc[0]
            h = p0.rect.height
            best_sz, cands = 0.0, []
            for b in p0.get_text("dict").get("blocks", []):
                if b.get("type") != 0 or b["bbox"][1] > 0.45 * h:
                    continue
                for l in b.get("lines", []):
                    txt = " ".join("".join(sp["text"] for sp in l["spans"]).split())
                    if not txt or len(txt) < 4:
                        continue
                    sz = max((sp.get("size", 0) for sp in l["spans"]), default=0)
                    if sz > best_sz + 0.5:
                        best_sz, cands = sz, [txt]
                    elif abs(sz - best_sz) <= 0.8:
                        cands.append(txt)
            if cands:
                title = " ".join(cands[:3]).strip()
        if not title:
            title = slug
        raw_auth = (info.get("author") or "").strip()
        authors = [a.strip() for a in re.split(r"\s*[,;]\s*|\s+and\s+", raw_auth) if a.strip()] if raw_auth else []
        meta = {
            "id": slug,
            "source_type": source_type,
            "title": title,
            "authors": authors,
            "published": "",
            "updated": "",
            "abstract": "",
            "categories": [],
            "comment": None,
            "doi": None,
            "pages": len(doc),
            "links": {},
        }
    if extra:
        for k, v in extra.items():
            if v:
                meta[k] = v
    return meta


def _parse_html_meta(html_text, base_url):
    """Extract PDF URL (or linked arXiv URL), title, and authors from an academic/project landing page."""
    pdf_url, arxiv_id, title, authors = None, None, None, []
    for tag in re.findall(r"<meta\b[^>]+>", html_text, re.I):
        nm = re.search(r'name\s*=\s*["\']([^"\']+)["\']', tag, re.I)
        ct = re.search(r'content\s*=\s*["\']([^"\']+)["\']', tag, re.I)
        if not (nm and ct):
            continue
        k, v = nm.group(1).lower(), html_mod.unescape(ct.group(1)).strip()
        if k == "citation_pdf_url" and not pdf_url:
            pdf_url = urllib.parse.urljoin(base_url, v)
        elif k == "citation_arxiv_id" and not arxiv_id:
            am_id = ARXIV_ID_RE.match(v)
            if am_id:
                arxiv_id = am_id.group("id")
        elif k == "citation_title" and not title:
            title = v
        elif k == "citation_author":
            authors.append(v)

    if not pdf_url:
        # <link rel="alternate" type="application/pdf" href="...">
        for tag in re.findall(r"<link\b[^>]+>", html_text, re.I):
            if re.search(r'type\s*=\s*["\']application/pdf["\']', tag, re.I):
                hm = re.search(r'href\s*=\s*["\']([^"\']+)["\']', tag, re.I)
                if hm:
                    pdf_url = urllib.parse.urljoin(base_url, html_mod.unescape(hm.group(1)).strip())
                    break

    # Scan anchor tags for arXiv links or direct PDF links when metadata lacked them
    if not pdf_url and not arxiv_id:
        arxiv_hits, pdf_hits = [], []
        for hm in re.finditer(r'<a\b[^>]*href\s*=\s*["\']([^"\']+)["\'][^>]*>(.*?)</a>', html_text, re.I | re.S):
            href = urllib.parse.urljoin(base_url, html_mod.unescape(hm.group(1)).strip())
            label = re.sub(r"<[^>]+>", " ", hm.group(2)).strip().lower()
            am = ARXIV_URL_RE.match(href)
            if am:
                score = 3 if any(w in label for w in ("paper", "pdf", "arxiv", "preprint")) else 1
                arxiv_hits.append((score, am.group("id")))
            elif re.search(r"\.pdf(?:\?.*|#.*)?$", href, re.I) or "/pdf?" in href.lower():
                score = 3 if any(w in label for w in ("paper", "pdf", "preprint", "download", "full text")) else 1
                pdf_hits.append((score, href))
        # Prefer a single unambiguous arXiv paper (or highest-scoring paper/arXiv link)
        uniq_arxiv = {aid for _, aid in arxiv_hits}
        if len(uniq_arxiv) == 1:
            arxiv_id = next(iter(uniq_arxiv))
        elif arxiv_hits and max(s for s, _ in arxiv_hits) >= 3:
            arxiv_id = sorted(arxiv_hits, key=lambda x: -x[0])[0][1]
        elif pdf_hits:
            pdf_url = sorted(pdf_hits, key=lambda x: -x[0])[0][1]

    # Check if discovered pdf_url itself points to arXiv
    if pdf_url and not arxiv_id:
        am = ARXIV_URL_RE.match(pdf_url)
        if am:
            arxiv_id = am.group("id")

    # OpenReview forum?id=... -> pdf?id=...
    if not pdf_url and not arxiv_id and "openreview.net/forum" in base_url.lower():
        pdf_url = re.sub(r"/forum\b", "/pdf", base_url, count=1, flags=re.I)

    return pdf_url, arxiv_id, title, authors


def _fetch_arxiv(info, raw):
    aid = info["id"]
    base_id = info["base_id"]
    meta_path = raw / "metadata.json"
    if not meta_path.exists():
        xml, _, _ = get(f"https://export.arxiv.org/api/query?id_list={aid}")
        ns = {"a": "http://www.w3.org/2005/Atom", "x": "http://arxiv.org/schemas/atom"}
        e = ET.fromstring(xml).find("a:entry", ns)
        if e is None or e.findtext("a:title", "", ns).strip().lower() == "error":
            raise SystemExit(f"fetch.py: arXiv API returned no entry for {aid}")
        meta = {
            "id": aid,
            "title": " ".join(e.findtext("a:title", "", ns).split()),
            "authors": [a.findtext("a:name", "", ns) for a in e.findall("a:author", ns)],
            "published": e.findtext("a:published", "", ns),
            "updated": e.findtext("a:updated", "", ns),
            "abstract": " ".join(e.findtext("a:summary", "", ns).split()),
            "categories": [c.get("term") for c in e.findall("a:category", ns)],
            "comment": e.findtext("x:comment", "", ns),
            "doi": f"10.48550/arXiv.{base_id}",
            "links": {
                "abs": f"https://arxiv.org/abs/{aid}",
                "pdf": f"https://arxiv.org/pdf/{aid}",
                "html": f"https://arxiv.org/html/{aid}",
                "source": f"https://arxiv.org/src/{aid}",
            },
        }
        try:
            get(meta["links"]["html"])
            meta["html_available"] = True
        except Exception:
            meta["html_available"] = False
        meta_path.write_text(json.dumps(meta, indent=1, ensure_ascii=False))
    meta = json.loads(meta_path.read_text())
    if "license" not in meta:  # the Atom API has no licence field; OAI-PMH does
        try:
            rec, _, _ = get(
                f"https://oaipmh.arxiv.org/oai?verb=GetRecord&identifier=oai:arXiv.org:{base_id}&metadataPrefix=arXiv"
            )
            lic = ET.fromstring(rec).find(".//{http://arxiv.org/OAI/arXiv/}license")
            meta["license"] = lic.text.strip() if lic is not None and lic.text else None
        except Exception as ex:
            print(f"licence lookup failed ({ex}); header will omit it")
        else:
            meta_path.write_text(json.dumps(meta, indent=1, ensure_ascii=False))
    if not (raw / "paper.pdf").exists():
        (raw / "paper.pdf").write_bytes(get(f"https://arxiv.org/pdf/{aid}")[0])
    # PAPER_ROUTE=pdf skips the source (to test the PDF route on a paper that has TeX); a PDF-only submission is
    # remembered in raw/no_tex_source so later runs do not ask arXiv again
    if not (raw / "src").exists() and os.environ.get("PAPER_ROUTE") != "pdf" and not (raw / "no_tex_source").exists():
        data, _, _ = get(f"https://arxiv.org/src/{aid}")
        if data[:4] == b"%PDF":
            (raw / "no_tex_source").write_text("arXiv /src returned the PDF: no TeX source was submitted\n")
            print("no TeX source on arXiv (PDF-only submission); using the PDF route")
        else:
            (raw / "source.tar.gz").write_bytes(data)
            _extract_source_archive(data, raw / "src")


def _extract_source_archive(data, dest):
    """Safely and atomically unpack an arXiv tar/gzip source bundle into dest with size/member caps."""
    tmp = dest.parent / f".{dest.name}_tmp_{os.getpid()}"
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    try:
        try:
            with tarfile.open(fileobj=io.BytesIO(data)) as tf:
                members = tf.getmembers()
                if len(members) > MAX_TAR_MEMBERS:
                    raise ValueError(f"source archive has {len(members)} members (limit {MAX_TAR_MEMBERS})")
                total = 0
                for m in members:
                    if m.size < 0 or m.size > MAX_TAR_FILE_BYTES:
                        raise ValueError(f"archive member {m.name!r} exceeds per-file limit ({m.size} bytes)")
                    total += m.size
                    if total > MAX_TAR_TOTAL_BYTES:
                        raise ValueError(f"archive exceeds total unpacked limit ({MAX_TAR_TOTAL_BYTES} bytes)")
                    if m.issym() or m.islnk() or m.isdev():
                        raise ValueError(f"disallowed archive member type: {m.name!r}")
                tf.extractall(tmp, filter="data")
        except tarfile.ReadError:
            # Single gzipped .tex file: stream-decompress with a hard byte cap
            with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
                chunks, total = [], 0
                while True:
                    chunk = gz.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_GZIP_BYTES:
                        raise ValueError(f"gzipped source exceeds {MAX_GZIP_BYTES} byte limit")
                    chunks.append(chunk)
            (tmp / "main.tex").write_bytes(b"".join(chunks))
        if dest.exists():
            shutil.rmtree(dest)
        tmp.rename(dest)
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def _fetch_local(info, raw):
    src = pathlib.Path(info["path"])
    pdf_dest = raw / "paper.pdf"
    if not pdf_dest.exists():
        # cli.py writes raw/paper.pdf itself before this runs; this copy is for fetch.py run on its own
        try:
            paper_pdf.place(pdf_dest, paper_pdf.read_input(src))
        except paper_pdf.Refused as e:
            raise SystemExit(f"fetch.py: local file {src}: {e}")
    if not (raw / "no_tex_source").exists():
        (raw / "no_tex_source").write_text(f"local PDF input ({src.name}): using the PDF route\n")
    meta_path = raw / "metadata.json"
    if not meta_path.exists():
        meta = _extract_pdf_metadata(
            pdf_dest,
            info["slug"],
            "local_pdf",
            extra={"source_file": src.name, "source_path": str(src)},
        )
        meta_path.write_text(json.dumps(meta, indent=1, ensure_ascii=False))


BOT_CHALLENGE_RE = re.compile(
    r"verifying your browser|checking your browser|just a moment\.\.\.|attention required!"
    r"|enable javascript and cookies|cf-browser-verification|please verify you are a human",
    re.I,
)


DOI_IN_URL_RE = re.compile(r"(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)")


def _is_bot_challenge(html_text, final_url):
    u = final_url.lower()
    return "/challenge?" in u or "/cdn-cgi/challenge" in u or bool(BOT_CHALLENGE_RE.search(html_text[:8192]))


def _extract_doi_from_url(url):
    u = urllib.parse.unquote(url)
    m = DOI_IN_URL_RE.search(u)
    if not m:
        return None
    doi = re.sub(r"[).,;]+$", "", m.group(1))
    doi = re.sub(r"/(?:pdf|full|abstract|epdf|html)$", "", doi, flags=re.I)
    return doi


def _extract_openalex_mirrors(work):
    """Return (arxiv_id, oa_pdf_url, title, authors) from an OpenAlex work JSON object."""
    arxiv_id, pdf_url = None, None
    title = (work.get("display_name") or work.get("title") or "").strip() or None
    authors = [
        a["author"]["display_name"]
        for a in (work.get("authorships") or [])
        if (a.get("author") or {}).get("display_name")
    ]
    cand_urls = []
    for loc in [work.get("best_oa_location"), work.get("primary_location"), *(work.get("locations") or [])]:
        if not isinstance(loc, dict):
            continue
        for k in ("pdf_url", "landing_page_url"):
            if loc.get(k):
                cand_urls.append((k, loc[k]))
    oa_url = (work.get("open_access") or {}).get("oa_url")
    if oa_url:
        cand_urls.append(("oa_url", oa_url))
    for k, u in cand_urls:
        am = ARXIV_URL_RE.match(str(u).strip())
        if am and not arxiv_id:
            arxiv_id = am.group("id")
        if k == "pdf_url" and not pdf_url and str(u).startswith("http"):
            pdf_url = str(u).strip()
    if not arxiv_id:
        for v in (work.get("ids") or {}).values():
            am = ARXIV_URL_RE.match(str(v or "").strip())
            if am:
                arxiv_id = am.group("id")
                break
    return arxiv_id, pdf_url, title, authors


def _resolve_open_mirror(url, doi_hint=None, title_hint=None):
    """Query public OpenReview/OpenAlex APIs for an arXiv ID or open-access PDF mirror."""
    title = title_hint
    doi = doi_hint or _extract_doi_from_url(url)

    # 1. OpenReview public API (often accessible even when web /forum or /pdf is behind /challenge)
    if "openreview.net" in url.lower():
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        or_id = (qs.get("id") or [None])[0]
        if or_id:
            for api in ("https://api2.openreview.net/notes?id=", "https://api.openreview.net/notes?id="):
                try:
                    raw_j, _, _ = get(api + urllib.parse.quote(or_id))
                    notes = json.loads(raw_j.decode("utf-8", "replace")).get("notes") or []
                    if notes:
                        c = notes[0].get("content") or {}
                        tv = c.get("title")
                        t = tv.get("value") if isinstance(tv, dict) else tv
                        if t:
                            title = str(t).strip()
                            break
                except Exception:
                    continue

    # 2. OpenAlex lookup by DOI (exact) or title (high-overlap match)
    works = []
    if doi:
        try:
            raw_j, _, _ = get("https://api.openalex.org/works/https://doi.org/" + urllib.parse.quote(doi, safe="/"))
            w = json.loads(raw_j.decode("utf-8", "replace"))
            if isinstance(w, dict) and w.get("id"):
                works.append(w)
        except Exception:
            pass
    if not works and title:
        try:
            q = urllib.parse.urlencode({"search": title, "per-page": "3"})
            raw_j, _, _ = get(f"https://api.openalex.org/works?{q}")
            tw = set(re.findall(r"[a-z0-9]+", title.lower()))
            for w in json.loads(raw_j.decode("utf-8", "replace")).get("results") or []:
                ww = set(re.findall(r"[a-z0-9]+", (w.get("display_name") or "").lower()))
                if tw and ww and len(tw & ww) / max(len(tw), len(ww)) >= 0.75:
                    works.append(w)
                    break
        except Exception:
            pass
    oa_title, oa_authors = title, []
    for w in works:
        arx, pdf_u, wt, wa = _extract_openalex_mirrors(w)
        if wt and not oa_title:
            oa_title = wt
        if wa and not oa_authors:
            oa_authors = wa
        if arx or pdf_u:
            return {"arxiv_id": arx, "pdf_url": pdf_u, "title": wt or title, "authors": wa, "doi": doi}

    # 3. Crossref DOI -> title fallback when OpenAlex lacked a match
    if doi and not oa_title:
        try:
            raw_j, _, _ = get("https://api.crossref.org/works/" + urllib.parse.quote(doi, safe="/"))
            msg = json.loads(raw_j.decode("utf-8", "replace")).get("message") or {}
            tl = msg.get("title") or []
            if tl:
                oa_title = str(tl[0]).strip()
        except Exception:
            pass

    # 4. arXiv exact-title API search fallback (high token overlap >= 0.85)
    if oa_title:
        try:
            q_title = re.sub(r'["\n\r]+', " ", oa_title).strip()
            q = urllib.parse.urlencode({"search_query": f'ti:"{q_title}"', "max_results": "3"})
            xml, _, _ = get(f"https://export.arxiv.org/api/query?{q}")
            ns = {"a": "http://www.w3.org/2005/Atom"}
            tw = set(re.findall(r"[a-z0-9]+", oa_title.lower()))
            for e in ET.fromstring(xml).findall("a:entry", ns):
                et = " ".join((e.findtext("a:title", "", ns) or "").split())
                ew = set(re.findall(r"[a-z0-9]+", et.lower()))
                eid_url = (e.findtext("a:id", "", ns) or "").strip()
                am = ARXIV_URL_RE.match(eid_url)
                if am and tw and ew and len(tw & ew) / max(len(tw), len(ew)) >= 0.85:
                    return {
                        "arxiv_id": am.group("id"),
                        "pdf_url": None,
                        "title": et,
                        "authors": [a.findtext("a:name", "", ns) for a in e.findall("a:author", ns)] or oa_authors,
                        "doi": doi,
                    }
        except Exception:
            pass
    return None


def _try_mirror_fallback(url, raw, info, doi_hint=None, title_hint=None):
    """Attempt open-mirror resolution via OpenAlex/OpenReview; returns True if fetched into raw/."""
    mirror = _resolve_open_mirror(url, doi_hint=doi_hint, title_hint=title_hint)
    if not mirror:
        return False
    if mirror.get("arxiv_id"):
        arx_info = resolve_input(mirror["arxiv_id"])
        print(f"resolved open mirror via OpenAlex/API -> arXiv {arx_info['id']}; fetching arXiv PDF + TeX source")
        _fetch_arxiv(arx_info, raw)
        return True
    if mirror.get("pdf_url"):
        try:
            data, _, final_u = get(mirror["pdf_url"])
            if data[:4] == b"%PDF":
                print(f"resolved open-access PDF mirror -> {final_u}")
                (raw / "paper.pdf").write_bytes(data)
                if not (raw / "no_tex_source").exists():
                    (raw / "no_tex_source").write_text(f"open-access PDF mirror ({final_u}): using the PDF route\n")
                meta = _extract_pdf_metadata(
                    raw / "paper.pdf",
                    info["slug"],
                    "url_pdf",
                    extra={
                        "source_url": url,
                        "title": mirror.get("title"),
                        "authors": mirror.get("authors"),
                        "doi": mirror.get("doi"),
                        "links": {"landing": url, "pdf": final_u},
                    },
                )
                (raw / "metadata.json").write_text(json.dumps(meta, indent=1, ensure_ascii=False))
                return True
        except Exception:
            pass
    return False


def _fetch_url(info, raw):
    url = info["url"]
    pdf_dest = raw / "paper.pdf"
    html_meta = {}
    if not pdf_dest.exists():
        try:
            data, ctype, final_url = get(url)
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                if _try_mirror_fallback(url, raw, info):
                    return
                raise SystemExit(
                    f"fetch.py: {url} returned HTTP {e.code} (likely bot/access protection) and no open mirror was found; "
                    f"download the PDF in a browser and pass the local .pdf path (or pass an arXiv ID/URL)"
                ) from e
            raise
        if data[:4] != b"%PDF":
            if "html" in ctype.lower() or b"<html" in data[:4096].lower() or b"<!doctype html" in data[:4096].lower():
                html_text = data.decode("utf-8", "replace")
                if _is_bot_challenge(html_text, final_url):
                    if _try_mirror_fallback(url, raw, info):
                        return
                    raise SystemExit(
                        f"fetch.py: {url} is behind a browser/bot challenge ({final_url}) and no open mirror was found; "
                        f"download the PDF in a browser and pass the local .pdf path (or pass an arXiv ID/URL)"
                    )
                pdf_url, arxiv_id, title, authors = _parse_html_meta(html_text, final_url)
                if arxiv_id:
                    arx_info = resolve_input(arxiv_id)
                    print(f"discovered arXiv paper {arx_info['id']} from {final_url}; fetching arXiv PDF + TeX source")
                    _fetch_arxiv(arx_info, raw)
                    return
                if not pdf_url:
                    if _try_mirror_fallback(url, raw, info, title_hint=title):
                        return
                    raise SystemExit(
                        f"fetch.py: URL {url} returned HTML with no citation_pdf_url, arXiv link, or PDF link"
                    )
                if title:
                    html_meta["title"] = title
                if authors:
                    html_meta["authors"] = authors
                html_meta["links"] = {"landing": final_url, "pdf": pdf_url}
                try:
                    data, _, final_url = get(pdf_url)
                except urllib.error.HTTPError as e:
                    if e.code in (403, 429):
                        if _try_mirror_fallback(url, raw, info, title_hint=title):
                            return
                        raise SystemExit(
                            f"fetch.py: discovered PDF URL {pdf_url} returned HTTP {e.code} (likely bot/access protection); "
                            f"download the PDF in a browser and pass the local .pdf path (or pass an arXiv ID/URL)"
                        ) from e
                    raise
                if data[:4] != b"%PDF":
                    if _is_bot_challenge(data.decode("utf-8", "replace"), final_url):
                        if _try_mirror_fallback(url, raw, info, title_hint=title):
                            return
                        raise SystemExit(
                            f"fetch.py: discovered PDF URL {pdf_url} is behind a browser/bot challenge; "
                            f"download the PDF in a browser and pass the local .pdf path"
                        )
                    raise SystemExit(f"fetch.py: discovered PDF URL {pdf_url} did not return a PDF")
            else:
                raise SystemExit(f"fetch.py: URL {url} did not return a PDF (Content-Type: {ctype})")
        else:
            html_meta["links"] = {"pdf": final_url}
        pdf_dest.write_bytes(data)
    if not (raw / "no_tex_source").exists():
        (raw / "no_tex_source").write_text(f"direct PDF URL ({url}): using the PDF route\n")
    meta_path = raw / "metadata.json"
    if not meta_path.exists():
        meta = _extract_pdf_metadata(
            pdf_dest,
            info["slug"],
            "url_pdf",
            extra={"source_url": url, **html_meta},
        )
        meta_path.write_text(json.dumps(meta, indent=1, ensure_ascii=False))


def main(spec, out):
    info = resolve_input(spec)
    raw = pathlib.Path(out) / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    if info["kind"] == "arxiv":
        _fetch_arxiv(info, raw)
    elif info["kind"] == "local":
        _fetch_local(info, raw)
    else:
        _fetch_url(info, raw)
    print(json.dumps(json.loads((raw / "metadata.json").read_text()), indent=1)[:600])


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--resolve-slug":
        print(resolve_input(sys.argv[2])["slug"])
    elif len(sys.argv) == 3:
        main(sys.argv[1], sys.argv[2])
    else:
        raise SystemExit("usage: fetch.py <arxiv_id | url | local.pdf> <paper_dir>")
