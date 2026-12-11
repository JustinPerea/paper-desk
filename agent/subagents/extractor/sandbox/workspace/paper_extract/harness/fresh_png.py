"""A raster figure from the TeX source, decoded and written again as a PNG that holds only its pixels.

A file copied byte for byte keeps whatever text its format can carry: a JPEG's EXIF, XMP and comment segments, a PNG's
tEXt, zTXt and iTXt chunks. This writes the decoded pixels and keeps only the four chunks a PNG needs (IHDR, PLTE, IDAT,
IEND), so none of that text reaches out/. A JPEG's EXIF orientation goes with it, which matches the PDF: pdfTeX and
XeTeX print a JPEG in its stored pixel order and ignore that tag.
"""
import struct
import sys

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
CRITICAL = (b"IHDR", b"PLTE", b"IDAT", b"IEND")
# the most pixels decoded for one figure (a 40-megapixel RGBA image is 160 MB); a larger one is not decoded
MAX_PIXELS = 40_000_000
# JPEG start-of-frame markers, which carry the image size (C4, C8 and CC are other segments)
SOF = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}


def critical_png(data):
    """The PNG with every ancillary chunk removed. Raises ValueError when it is not a well-formed PNG."""
    if not data.startswith(PNG_SIGNATURE):
        raise ValueError("not a PNG")
    out, i, types = [PNG_SIGNATURE], len(PNG_SIGNATURE), []
    while i < len(data):
        if i + 12 > len(data):
            raise ValueError("truncated chunk")
        (n,) = struct.unpack(">I", data[i:i + 4])
        kind, end = data[i + 4:i + 8], i + 12 + n
        if end > len(data):
            raise ValueError("truncated chunk")
        types.append(kind)
        if kind in CRITICAL:
            out.append(data[i:end])
        i = end
        if kind == b"IEND":
            break
    if not types or types[0] != b"IHDR" or types[-1] != b"IEND" or b"IDAT" not in types or i != len(data):
        raise ValueError("not a well-formed PNG")
    return b"".join(out)


def pixel_size(head):
    """(width, height) read from the start of a PNG or JPEG file without decoding it, or None."""
    if head.startswith(PNG_SIGNATURE) and head[12:16] == b"IHDR" and len(head) >= 24:
        return struct.unpack(">II", head[16:24])
    if not head.startswith(b"\xff\xd8"):
        return None
    i = 2
    while i + 4 <= len(head):
        if head[i] != 0xFF:
            return None
        marker = head[i + 1]
        if marker == 0xFF:              # fill byte
            i += 1
            continue
        if marker in (0x01, *range(0xD0, 0xD8)):   # markers without a length
            i += 2
            continue
        (n,) = struct.unpack(">H", head[i + 2:i + 4])
        if marker in SOF:
            if i + 9 > len(head):
                return None
            h, w = struct.unpack(">HH", head[i + 5:i + 9])
            return w, h
        if marker in (0xD9, 0xDA) or n < 2:   # end of image or start of scan before any frame header
            return None
        i += 2 + n
    return None


def write(src, dest):
    """Decode the PNG or JPEG at src and write its pixels to dest as a PNG with only critical chunks. False, with
    nothing written, when the file is not one this reads or is larger than MAX_PIXELS."""
    with open(src, "rb") as fh:
        head = fh.read(1 << 20)
    size = pixel_size(head)
    if size is None or not 0 < size[0] * size[1] <= MAX_PIXELS:
        return False
    import pymupdf
    try:
        pix = pymupdf.Pixmap(str(src))
        if pix.width * pix.height > MAX_PIXELS:
            return False
        if pix.colorspace is None or pix.colorspace.n not in (1, 3):   # CMYK and others: PNG holds gray or RGB
            pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        data = critical_png(pix.tobytes("png"))
    except Exception as e:   # an image MuPDF can't read, in any of the forms its errors take
        print(f"WARNING: a figure image could not be decoded ({type(e).__name__})", file=sys.stderr)
        return False
    with open(dest, "wb") as fh:
        fh.write(data)
    return True
