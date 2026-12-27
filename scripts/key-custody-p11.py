"""在 PKCS#11 令牌内使用不可导出的 AES 密钥保护托管快照。"""
import base64
import os
import pathlib
import re
import sys

import PyKCS11 as p


def require(value):
    if not value:
        raise ValueError()


def operate(action, session, label):
    template = [(p.CKA_CLASS, p.CKO_SECRET_KEY), (p.CKA_KEY_TYPE, p.CKK_AES),
                (p.CKA_LABEL, label)]
    found = session.findObjects(template)
    if action == 'create':
        require(not found)
        session.generateKey(template + [
            (p.CKA_VALUE_LEN, 32), (p.CKA_TOKEN, True), (p.CKA_PRIVATE, True),
            (p.CKA_SENSITIVE, True), (p.CKA_EXTRACTABLE, False),
            (p.CKA_ENCRYPT, True), (p.CKA_DECRYPT, True),
            (p.CKA_WRAP, False), (p.CKA_UNWRAP, False),
        ], p.Mechanism(p.CKM_AES_KEY_GEN, None))
        found = session.findObjects(template)
    require(len(found) == 1)
    key = found[0]
    attrs = session.getAttributeValue(key, [
        p.CKA_VALUE_LEN, p.CKA_TOKEN, p.CKA_PRIVATE, p.CKA_LOCAL,
        p.CKA_SENSITIVE, p.CKA_ALWAYS_SENSITIVE, p.CKA_EXTRACTABLE,
        p.CKA_NEVER_EXTRACTABLE, p.CKA_ENCRYPT, p.CKA_DECRYPT,
    ])
    require(list(attrs) == [32, True, True, True, True, True, False, True, True, True])
    if action == 'create':
        return
    require(action in ('seal', 'open'))
    context = sys.argv[2].encode('utf-8')
    raw = sys.stdin.buffer.read(262145)
    require(0 < len(raw) <= 262144)
    if action == 'seal':
        iv = os.urandom(12)
        ciphertext = session.encrypt(key, raw, p.AES_GCM_Mechanism(iv, context, 128))
        output = base64.b64encode(iv + bytes(ciphertext))
    else:
        blob = base64.b64decode(raw, validate=True)
        require(len(blob) > 28)
        output = bytes(session.decrypt(key, blob[12:], p.AES_GCM_Mechanism(blob[:12], context, 128)))
    sys.stdout.buffer.write(output)


def main():
    env = os.environ
    module = pathlib.Path(env['CUSTODY_PKCS11_MODULE'])
    pin = pathlib.Path(env['CUSTODY_PKCS11_PIN_FILE'])
    require(module.is_absolute() and pin.is_absolute())
    label = env['CUSTODY_PKCS11_KEY']
    require(re.fullmatch('[a-zA-Z0-9_.-]{1,64}', label))
    library = p.PyKCS11Lib()
    library.load(str(module))
    slots = [slot for slot in library.getSlotList(tokenPresent=True)
             if library.getTokenInfo(slot).label.strip() == env['CUSTODY_PKCS11_TOKEN']]
    require(len(slots) == 1)
    action = sys.argv[1]
    flags = p.CKF_SERIAL_SESSION | (p.CKF_RW_SESSION if action == 'create' else 0)
    session = library.openSession(slots[0], flags)
    try:
        session.login(pin.read_text(encoding='utf8').strip())
        try:
            operate(action, session, label)
        finally:
            session.logout()
    finally:
        session.closeSession()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('PKCS#11 操作失败')
