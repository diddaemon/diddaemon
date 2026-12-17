"""Generate independent public vectors for the diddaemon client edge profile, KERI protocol v2.

Run with the KERIpy v2-spec reference interpreter: python -I tests/fixtures/edge_derivation.py.
"""

import base64
import ctypes
import ctypes.util
import hashlib
import json
from pathlib import Path
import subprocess
import tarfile
import io
import unicodedata

import keri
from keri.core import eventing, signing
from keri.kering import Kinds, Vrsn_2_0


KERIPY_PIN = "2b19fa875d8c803c613087102db51b9e07124588"  # kentbull/keripy v2-spec
LABEL = b"diddaemon/edge-derivation/v2"
STEM = "diddaemon/edge/v1/"


def outer_argon2id(password, salt):
    """Call the independent Homebrew libargon2 C reference with p=4 explicitly."""
    library = ctypes.CDLL(ctypes.util.find_library("argon2") or "/opt/homebrew/lib/libargon2.dylib")
    function = library.argon2id_hash_raw
    function.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32,
                         ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t,
                         ctypes.c_void_p, ctypes.c_size_t]
    function.restype = ctypes.c_int
    output = ctypes.create_string_buffer(16)
    password_buffer = ctypes.create_string_buffer(password)
    salt_buffer = ctypes.create_string_buffer(salt)
    result = function(3, 65536, 4, password_buffer, len(password), salt_buffer, len(salt), output, 16)
    assert result == 0, result
    return output.raw


def frame(value):
    return len(value).to_bytes(4, "big") + value


def derive(tenant, canonical_email, password):
    """The public salt, framed label, tenant and email, and the stretched secret and edge key."""
    framed = frame(LABEL) + frame(tenant.encode()) + frame(canonical_email.encode())
    public_salt = hashlib.sha256(framed).digest()[:16]
    derived = outer_argon2id(password.encode(), public_salt)
    salter = signing.Salter(raw=derived, tier="low")
    signer = salter.signer(path=STEM + "00", transferable=False, tier="low", temp=False)
    return framed, public_salt, derived, signer


def wire(event, signer):
    # diddaemon's edge profile carries one bare ControllerIdxSigs group (framed, no AttachmentGroup).
    return bytes(eventing.messagize(event, sigers=[signer.sign(event.raw, index=0)],
                                    gvrsn=Vrsn_2_0, framed=True))


def main():
    # The imported keri package must be byte-identical to src/keri at the pinned commit.
    checkout = Path(__file__).resolve().parents[5] / "keri" / "core" / "python" / "keripy"
    archive = subprocess.check_output(["git", "archive", KERIPY_PIN, "src/keri"], cwd=checkout)
    imported = Path(keri.__file__).resolve().parent
    with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
        for member in tree.getmembers():
            if member.isfile():
                relative = Path(member.name).relative_to("src/keri")
                assert (imported / relative).read_bytes() == tree.extractfile(member).read(), relative
    raw_email = "\tExample.User+did@Example.COM "
    canonical_email = raw_email.strip(" \t").lower()
    raw_password = "  Correct Horse e\u0301 Battery Staple  "
    password = unicodedata.normalize("NFC", raw_password)
    tenant, other_tenant = "default", "acme"
    framed, public_salt, derived, current_nontrans = derive(tenant, canonical_email, password)
    _, other_salt, _, other_signer = derive(other_tenant, canonical_email, password)
    nontrans = eventing.incept(keys=[current_nontrans.verfer.qb64], isith="1", ndigs=[],
                               nsith="0", toad=0, wits=[], cnfg=[], data=[],
                               pvrsn=Vrsn_2_0, gvrsn=Vrsn_2_0, kind=Kinds.json)
    result = {
        "reference": {"keripyCommit": KERIPY_PIN, "keripyBranch": "kentbull/keripy v2-spec",
                      "protocol": "KERI 2.0", "argon2": "Homebrew libargon2"},
        "input": {"tenant": tenant, "email": raw_email, "canonicalEmail": canonical_email,
                  "password": raw_password, "normalizedPassword": password},
        "framingHex": framed.hex(),
        "publicSaltHex": public_salt.hex(),
        "derivedSecretHex": derived.hex(),
        "paths": {"current": STEM + "00"},
        "currentSeedHex": current_nontrans.raw.hex(),
        "rawPublicKeyHex": current_nontrans.verfer.raw.hex(),
        "nontransferable": {"aid": nontrans.pre, "key": current_nontrans.verfer.qb64,
                            "eventBase64": base64.b64encode(nontrans.raw).decode(),
                            "wireBase64": base64.b64encode(wire(nontrans, current_nontrans)).decode()},
        # The same email and password in another tenant: another salt, another edge.
        "otherTenant": {"tenant": other_tenant, "publicSaltHex": other_salt.hex(),
                        "key": other_signer.verfer.qb64},
    }
    print(json.dumps(result, indent=2, ensure_ascii=True))


if __name__ == "__main__":
    main()
