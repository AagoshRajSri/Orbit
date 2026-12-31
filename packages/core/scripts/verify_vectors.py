#!/usr/bin/env python3
"""
Independent Python cross-check implementation of Orbit v1 cryptographic
derivations and encodings against tests/vectors/orbit_v1_vectors.json.

Uses Python stdlib (hashlib, hmac, struct, json) + cryptography (OpenSSL/Rust
backed X25519, Ed25519, HKDF, ChaCha20Poly1305) + independent HChaCha20 subkey
derivation for XChaCha20-Poly1305. Zero shared code with @noble/* TypeScript.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import struct
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, x25519
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def _rotl32(v: int, c: int) -> int:
    return ((v << c) & 0xFFFF_FFFF) | (v >> (32 - c))


def _quarter_round(s: list[int], a: int, b: int, c: int, d: int) -> None:
    s[a] = (s[a] + s[b]) & 0xFFFF_FFFF
    s[d] = _rotl32(s[d] ^ s[a], 16)
    s[c] = (s[c] + s[d]) & 0xFFFF_FFFF
    s[b] = _rotl32(s[b] ^ s[c], 12)
    s[a] = (s[a] + s[b]) & 0xFFFF_FFFF
    s[d] = _rotl32(s[d] ^ s[a], 8)
    s[c] = (s[c] + s[d]) & 0xFFFF_FFFF
    s[b] = _rotl32(s[b] ^ s[c], 7)


def hchacha20(key32: bytes, nonce16: bytes) -> bytes:
    """RFC draft-irtf-cfrg-xchacha HChaCha20 subkey function."""
    consts = b"expand 32-byte k"
    state = list(struct.unpack("<4I8I4I", consts + key32 + nonce16))
    for _ in range(10):
        _quarter_round(state, 0, 4, 8, 12)
        _quarter_round(state, 1, 5, 9, 13)
        _quarter_round(state, 2, 6, 10, 14)
        _quarter_round(state, 3, 7, 11, 15)
        _quarter_round(state, 0, 5, 10, 15)
        _quarter_round(state, 1, 6, 11, 12)
        _quarter_round(state, 2, 7, 8, 13)
        _quarter_round(state, 3, 4, 9, 14)
    return struct.pack("<8I", *(state[0:4] + state[12:16]))


def xchacha20_poly1305_encrypt(key32: bytes, nonce24: bytes, plaintext: bytes, aad: bytes) -> bytes:
    subkey = hchacha20(key32, nonce24[:16])
    subnonce = b"\x00\x00\x00\x00" + nonce24[16:24]
    return ChaCha20Poly1305(subkey).encrypt(subnonce, plaintext, aad)


def xchacha20_poly1305_decrypt(key32: bytes, nonce24: bytes, ciphertext: bytes, aad: bytes) -> bytes:
    subkey = hchacha20(key32, nonce24[:16])
    subnonce = b"\x00\x00\x00\x00" + nonce24[16:24]
    return ChaCha20Poly1305(subkey).decrypt(subnonce, ciphertext, aad)


def x25519_pub(priv_bytes: bytes) -> bytes:
    return x25519.X25519PrivateKey.from_private_bytes(priv_bytes).public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )


def x25519_dh(priv_bytes: bytes, pub_bytes: bytes) -> bytes:
    priv = x25519.X25519PrivateKey.from_private_bytes(priv_bytes)
    pub = x25519.X25519PublicKey.from_public_bytes(pub_bytes)
    return priv.exchange(pub)


def lp(label: bytes) -> bytes:
    return bytes([len(label)]) + label


def derive_identity(seed: bytes, seed_ver: int, suite_id: int, device_id: int, inbox_epoch: int):
    zero_salt = b"\x00" * 32
    prefix = lp(b"Orbit-Seed-v1") + struct.pack(">BH", seed_ver, suite_id)
    ik_sig_seed = hkdf_sha256(seed, zero_salt, prefix + lp(b"IK_sig") + struct.pack(">I", device_id), 32)
    ik_dh_priv = hkdf_sha256(seed, zero_salt, prefix + lp(b"IK_dh") + struct.pack(">I", device_id), 32)
    inbox_id = hkdf_sha256(seed, zero_salt, prefix + lp(b"inbox_id") + struct.pack(">I", inbox_epoch), 16)
    recv_sec = hkdf_sha256(seed, zero_salt, prefix + lp(b"receive_secret") + struct.pack(">I", inbox_epoch), 32)

    ik_sig_key = ed25519.Ed25519PrivateKey.from_private_bytes(ik_sig_seed)
    ik_sig_pub = ik_sig_key.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    ik_dh_pub = x25519_pub(ik_dh_priv)
    bind_msg = (
        b"Orbit-IdBind-v1"
        + struct.pack(">BHI", 1, suite_id, device_id)
        + ik_sig_pub
        + ik_dh_pub
    )
    id_binding_sig = ik_sig_key.sign(bind_msg)
    return {
        "ik_sig_key": ik_sig_key,
        "ik_sig_pub": ik_sig_pub,
        "ik_dh_priv": ik_dh_priv,
        "ik_dh_pub": ik_dh_pub,
        "id_binding_sig": id_binding_sig,
        "inbox_id": inbox_id,
        "receive_secret": recv_sec,
    }


def main() -> None:
    vec_path = Path(__file__).resolve().parent.parent / "tests" / "vectors" / "orbit_v1_vectors.json"
    vec = json.loads(vec_path.read_text(encoding="utf-8"))

    proto_ver = vec["constants"]["protocolVersion"]
    suite_id = vec["constants"]["suiteId"]
    seed_ver = vec["constants"]["seedVersion"]
    device_id = vec["constants"]["deviceId"]
    assert (proto_ver, suite_id, seed_ver, device_id) == (1, 1, 1, 1)

    # 1. Seed -> Identity derivation
    alice0 = derive_identity(bytes.fromhex(vec["identity"]["aliceSeedHex"]), seed_ver, suite_id, device_id, 0)
    alice1 = derive_identity(bytes.fromhex(vec["identity"]["aliceSeedHex"]), seed_ver, suite_id, device_id, 1)
    bob0 = derive_identity(bytes.fromhex(vec["identity"]["bobSeedHex"]), seed_ver, suite_id, device_id, 0)

    assert alice0["ik_sig_pub"].hex() == vec["identity"]["aliceEpoch0"]["ikSigPubHex"]
    assert alice0["ik_dh_pub"].hex() == vec["identity"]["aliceEpoch0"]["ikDhPubHex"]
    assert alice0["id_binding_sig"].hex() == vec["identity"]["aliceEpoch0"]["idBindingSigHex"]
    assert alice0["inbox_id"].hex() == vec["identity"]["aliceEpoch0"]["inboxIdHex"]
    assert alice0["receive_secret"].hex() == vec["identity"]["aliceEpoch0"]["receiveSecretHex"]

    assert alice1["inbox_id"].hex() == vec["identity"]["aliceEpoch1"]["inboxIdHex"]
    assert alice1["receive_secret"].hex() == vec["identity"]["aliceEpoch1"]["receiveSecretHex"]

    assert bob0["ik_sig_pub"].hex() == vec["identity"]["bobEpoch0"]["ikSigPubHex"]
    assert bob0["ik_dh_pub"].hex() == vec["identity"]["bobEpoch0"]["ikDhPubHex"]
    assert bob0["id_binding_sig"].hex() == vec["identity"]["bobEpoch0"]["idBindingSigHex"]

    # 2. Bundle auth bytes & Ed25519 signature verification
    b = vec["bundle"]
    spk_priv = bytes.fromhex(b["spkSeedHex"])
    epk_priv = bytes.fromhex(b["epkSeedHex"])
    opk_priv = bytes.fromhex(b["opkSeedHex"])
    assert x25519_pub(spk_priv).hex() == b["spkPubHex"]
    assert x25519_pub(epk_priv).hex() == b["epkPubHex"]
    assert x25519_pub(opk_priv).hex() == b["opkPubHex"]

    expected_bundle_auth = (
        b"Orbit-Bundle-v1"
        + struct.pack(">BHI", proto_ver, suite_id, device_id)
        + bob0["inbox_id"]
        + struct.pack(">Q", b["bundleSeq"])
        + bob0["ik_sig_pub"]
        + bob0["ik_dh_pub"]
        + bob0["id_binding_sig"]
        + struct.pack(">I", b["spkId"])
        + bytes.fromhex(b["spkPubHex"])
        + struct.pack(">I", b["epkId"])
        + bytes.fromhex(b["epkPubHex"])
        + struct.pack(">I", b["pqLrId"])
        + bytes.fromhex(b["pqLrPubHex"])
        + struct.pack(">QQ", b["issuedAtMs"], b["expiresAtMs"])
    )
    assert expected_bundle_auth.hex() == b["bundleAuthBytesHex"]
    bob0["ik_sig_key"].public_key().verify(bytes.fromhex(b["bundleSigHex"]), expected_bundle_auth)

    # 3. PQXDH transcript, AD, and SK (using vector's FIPS 203 ss_kem + ct_kem)
    pq = vec["pqxdh"]
    ek_a_priv = bytes.fromhex(pq["ekASeedHex"])
    ek_a_pub = x25519_pub(ek_a_priv)
    assert ek_a_pub.hex() == pq["ekAPubHex"]
    ct_kem = bytes.fromhex(pq["ctKemHex"])
    ss_kem = bytes.fromhex(pq["ssKemHex"])

    expected_header = (
        struct.pack(">BHIBIBI", proto_ver, suite_id, b["spkId"], 1, b["opkId"], 0, b["pqLrId"])
        + ek_a_pub
        + ct_kem
    )
    assert expected_header.hex() == pq["headerBytesHex"]

    transcript_input = (
        lp(b"Orbit-PQXDH-Transcript-v1")
        + struct.pack(">BH", proto_ver, suite_id)
        + alice0["ik_sig_pub"] + alice0["ik_dh_pub"] + struct.pack(">I", device_id)
        + bob0["ik_sig_pub"] + bob0["ik_dh_pub"] + struct.pack(">I", device_id)
        + struct.pack(">IBIBI", b["spkId"], 0, b["pqLrId"], 1, b["opkId"])
        + ek_a_pub
        + ct_kem
    )
    t_hash = hashlib.sha256(transcript_input).digest()
    assert t_hash.hex() == pq["transcriptHashHex"]

    dh1 = x25519_dh(alice0["ik_dh_priv"], bytes.fromhex(b["spkPubHex"]))
    dh2 = x25519_dh(ek_a_priv, bob0["ik_dh_pub"])
    dh3 = x25519_dh(ek_a_priv, bytes.fromhex(b["spkPubHex"]))
    dh4 = x25519_dh(ek_a_priv, bytes.fromhex(b["opkPubHex"]))
    ikm = (b"\xff" * 32) + dh1 + dh2 + dh3 + dh4 + ss_kem
    sk = hkdf_sha256(ikm, b"\x00" * 32, lp(b"Orbit-PQXDH-v1") + struct.pack(">H", suite_id) + t_hash, 32)
    assert sk.hex() == pq["sessionKeyHex"]

    ad = (
        b"Orbit-AD-v1"
        + struct.pack(">BH", proto_ver, suite_id)
        + alice0["ik_sig_pub"] + alice0["ik_dh_pub"] + struct.pack(">I", device_id)
        + bob0["ik_sig_pub"] + bob0["ik_dh_pub"] + struct.pack(">I", device_id)
    )
    assert ad.hex() == pq["adHex"]
    init_replay_tag = hashlib.sha256(
        lp(b"Orbit-InitReplayTag-v1")
        + alice0["ik_dh_pub"]
        + struct.pack(">IBII", b["spkId"], 1, b["opkId"], b["pqLrId"])
        + ek_a_pub
        + ct_kem
    ).digest()
    assert init_replay_tag.hex() == pq["initReplayTagHex"]

    # 4. Double Ratchet KDF_RK, KDF_CK, AAD, XChaCha20-Poly1305
    rt = vec["ratchet"]
    dhs_priv = bytes.fromhex(rt["dhsASeedHex"])
    dhs_pub = x25519_pub(dhs_priv)
    assert dhs_pub.hex() == rt["dhsAPubHex"]

    dh_step = x25519_dh(dhs_priv, bytes.fromhex(b["spkPubHex"]))
    rk_out = hkdf_sha256(dh_step, sk, lp(b"Orbit-DR-Root-v1") + struct.pack(">BH", proto_ver, suite_id), 64)
    new_rk, cks = rk_out[:32], rk_out[32:]
    assert new_rk.hex() == rt["newRKHex"]
    assert cks.hex() == rt["cksHex"]

    next_cks = hmac.new(cks, b"\x01Orbit-DR-Chain-v1", hashlib.sha256).digest()
    mk = hmac.new(cks, b"\x02Orbit-DR-Msg-v1", hashlib.sha256).digest()
    assert next_cks.hex() == rt["nextCksHex"]
    assert mk.hex() == rt["mkHex"]

    aad = b"Orbit-DR-AAD-v1" + ad + dhs_pub + struct.pack(">II", 0, 0)
    assert aad.hex() == rt["ratchetAadHex"]

    ct = xchacha20_poly1305_encrypt(
        mk, bytes.fromhex(rt["nonce24Hex"]), bytes.fromhex(rt["paddedPlaintextHex"]), aad
    )
    assert ct.hex() == rt["ciphertextHex"]
    pt = xchacha20_poly1305_decrypt(mk, bytes.fromhex(rt["nonce24Hex"]), ct, aad)
    assert pt.hex() == rt["paddedPlaintextHex"]

    # 5. Safety Number (5,200 rounds of SHA-512)
    t_a = alice0["ik_sig_pub"] + alice0["ik_dh_pub"] + struct.pack(">I", device_id)
    t_b = bob0["ik_sig_pub"] + bob0["ik_dh_pub"] + struct.pack(">I", device_id)
    first, second = (t_a, t_b) if t_a <= t_b else (t_b, t_a)
    d = hashlib.sha512(b"Orbit-SafetyNum-v1" + struct.pack(">H", suite_id) + first + second).digest()
    for _ in range(1, 5200):
        d = hashlib.sha512(d + first + second).digest()
    sn_digits = ""
    for chunk in range(12):
        off = chunk * 5
        val = int.from_bytes(d[off : off + 5], "big") % 100_000
        sn_digits += f"{val:05d}"
    assert sn_digits == vec["safetyNumber"]["digits60"]

    # 6. Sealed Sender static-DH ss_mac (ADR 0003 Option B)
    ss = vec["sealedSender"]
    ek_ss_pub = x25519_pub(bytes.fromhex(ss["ekSsSeedHex"]))
    assert ek_ss_pub.hex() == ss["ekSsPubHex"]
    k_static = x25519_dh(alice0["ik_dh_priv"], bob0["ik_dh_pub"])
    assert k_static == x25519_dh(bob0["ik_dh_priv"], alice0["ik_dh_pub"])
    mac_info = (
        lp(b"Orbit-SS-MAC-v1")
        + struct.pack(">BH", proto_ver, suite_id)
        + alice0["ik_sig_pub"] + alice0["ik_dh_pub"] + struct.pack(">I", device_id)
        + bob0["ik_sig_pub"] + bob0["ik_dh_pub"] + struct.pack(">I", device_id)
    )
    k_mac = hkdf_sha256(ek_ss_pub, k_static, mac_info, 32)
    assert k_mac.hex() == ss["kMacHex"]
    mac_data = (
        lp(b"Orbit-SS-MacTag-v1")
        + bob0["inbox_id"]
        + bytes.fromhex(ss["envelopeIdHex"])
        + struct.pack(">I", b["epkId"])
        + ek_ss_pub
        + alice0["inbox_id"]
        + alice0["ik_sig_pub"]
        + alice0["ik_dh_pub"]
        + struct.pack(">I", device_id)
        + alice0["id_binding_sig"]
        + struct.pack(">B", 0)
        + struct.pack(">I", len(ct))
        + ct
    )
    ss_mac = hmac.new(k_mac, mac_data, hashlib.sha256).digest()
    assert ss_mac.hex() == ss["ssMacHex"]

    # 6b. Sealed-box KDF k_ss (Orbit-SealedSender-v1)
    epk_pub_bytes = bytes.fromhex(b["epkPubHex"])
    opk_pub_bytes = bytes.fromhex(b["opkPubHex"])
    dh_ss = x25519_dh(bytes.fromhex(ss["ekSsSeedHex"]), epk_pub_bytes)
    ss_info = lp(b"Orbit-SealedSender-v1") + struct.pack(">H", suite_id) + bob0["inbox_id"] + struct.pack(">I", b["epkId"]) + ek_ss_pub
    k_ss = hkdf_sha256(dh_ss, b"\x00" * 32, ss_info, 32)
    assert k_ss.hex() == ss["kSsHex"]

    # 6c. OTK signature (Orbit-OTK-v1)
    otk_auth = (
        lp(b"Orbit-OTK-v1")
        + struct.pack(">BHI", proto_ver, suite_id, device_id)
        + bob0["inbox_id"]
        + bob0["ik_sig_pub"]
        + bob0["ik_dh_pub"]
        + struct.pack(">BI", 1, b["opkId"])
        + opk_pub_bytes
        + struct.pack(">Q", b["expiresAtMs"])
    )
    bob0["ik_sig_key"].public_key().verify(bytes.fromhex(b["opkSigHex"]), otk_auth)

    # 7. EPK_UPDATE (Orbit-EpkUpdate-v1)
    eu = vec["epkUpdate"]
    eu_bytes = (
        lp(b"Orbit-EpkUpdate-v1")
        + struct.pack(">BHI", proto_ver, suite_id, device_id)
        + bob0["inbox_id"]
        + struct.pack(">I", b["epkId"])
        + epk_pub_bytes
        + struct.pack(">QQ", b["expiresAtMs"], eu["recordSeq"])
    )
    assert eu_bytes.hex() == eu["signBytesHex"]
    bob0["ik_sig_key"].public_key().verify(bytes.fromhex(eu["sigHex"]), eu_bytes)

    # 8. pqOt signature (Orbit-OTK-v1, kind = 0x02)
    pqot_auth = (
        lp(b"Orbit-OTK-v1")
        + struct.pack(">BHI", proto_ver, suite_id, device_id)
        + bob0["inbox_id"]
        + bob0["ik_sig_pub"]
        + bob0["ik_dh_pub"]
        + struct.pack(">BI", 2, b["pqOtId"])
        + bytes.fromhex(b["pqOtPubHex"])
        + struct.pack(">Q", b["expiresAtMs"])
    )
    bob0["ik_sig_key"].public_key().verify(bytes.fromhex(b["pqOtSigHex"]), pqot_auth)

    # 9. Second ratchet message after DH turn (Bob -> Alice) + skipped-key path
    rt2 = vec["ratchetTurn2"]
    dhs_b_priv = bytes.fromhex(rt2["dhsBSeedHex"])
    dhs_b_pub = x25519_pub(dhs_b_priv)
    assert dhs_b_pub.hex() == rt2["dhsBPubHex"]
    dh_turn2 = x25519_dh(dhs_b_priv, bytes.fromhex(vec["ratchet"]["dhsAPubHex"]))
    rk2_out = hkdf_sha256(dh_turn2, new_rk, lp(b"Orbit-DR-Root-v1") + struct.pack(">BH", proto_ver, suite_id), 64)
    rk2, cks_b = rk2_out[:32], rk2_out[32:]
    assert rk2.hex() == rt2["rk2Hex"]
    assert cks_b.hex() == rt2["cksBHex"]
    cks_b_next = hmac.new(cks_b, b"\x01Orbit-DR-Chain-v1", hashlib.sha256).digest()
    mk2 = hmac.new(cks_b, b"\x02Orbit-DR-Msg-v1", hashlib.sha256).digest()
    assert cks_b_next.hex() == rt2["cksBNextHex"]
    assert mk2.hex() == rt2["mk2Hex"]
    aad2 = b"Orbit-DR-AAD-v1" + ad + dhs_b_pub + struct.pack(">II", 0, 0)
    assert aad2.hex() == rt2["aad2Hex"]
    pt2 = xchacha20_poly1305_decrypt(mk2, bytes.fromhex(rt2["nonce2Hex"]), bytes.fromhex(rt2["ct2Hex"]), aad2)
    assert pt2.hex() == rt2["pt2Hex"]

    rs = vec["ratchetSkipped"]
    sk_in = bytes.fromhex(rs["inputCkHex"])
    sk_next = hmac.new(sk_in, b"\x01Orbit-DR-Chain-v1", hashlib.sha256).digest()
    sk_mk1 = hmac.new(sk_in, b"\x02Orbit-DR-Msg-v1", hashlib.sha256).digest()
    assert sk_next.hex() == rs["nextCkHex"]
    assert sk_mk1.hex() == rs["mkSkipped1Hex"]

    # 10. Full sealed envelope outer decrypt
    wire_env = bytes.fromhex(vec["fullSealedEnvelope"]["wireHex"])
    assert wire_env[0] == proto_ver
    env_id = wire_env[1:17]
    dest_inbox = wire_env[17:33]
    epk_id_wire = struct.unpack(">I", wire_env[33:37])[0]
    ek_ss_wire = wire_env[37:69]
    nonce_wire = wire_env[69:93]
    ct_len = struct.unpack(">I", wire_env[93:97])[0]
    sealed_ct = wire_env[97:]
    assert len(sealed_ct) == ct_len
    dh_env = x25519_dh(bytes.fromhex(b["epkSeedHex"]), ek_ss_wire)
    k_env = hkdf_sha256(dh_env, b"\x00" * 32, lp(b"Orbit-SealedSender-v1") + struct.pack(">H", suite_id) + dest_inbox + struct.pack(">I", epk_id_wire) + ek_ss_wire, 32)
    env_aad = struct.pack(">B", proto_ver) + dest_inbox + struct.pack(">I", epk_id_wire) + ek_ss_wire
    plain_outer = xchacha20_poly1305_decrypt(k_env, nonce_wire, sealed_ct, env_aad)
    assert len(plain_outer) == 2048

    print(
        "PYTHON_CROSSCHECK_OK: verified seed(epoch 0/1), id_bind, bundle_sig(inboxId+seq), otk_sig, pqot_sig, "
        "pqxdh(H_t,DH1..4,SK,AD), dr(KDF_RK,KDF_CK,Turn2,Skipped,XChaCha20-Poly1305), safetyNumber(5200x SHA-512), "
        "sealedSender(k_ss,ss_mac,fullEnvelope), epkUpdate(sig)"
    )


if __name__ == "__main__":
    main()

