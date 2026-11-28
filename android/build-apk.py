"""ساخت و امضای برنامهٔ اندروید گادپوری با ابزارهای نصب‌شده روی ویندوز."""

import argparse
import getpass
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile
import xml.etree.ElementTree as ET


def run(*parts, env=None):
    subprocess.run([str(part) for part in parts], check=True, env=env)


def android_sources(source, work, instrumentation):
    manifest = source / "AndroidManifest.xml"
    if not instrumentation:
        return sorted(source.glob("*.java")), manifest

    # تست روی فایل واقعی کار می‌کنه. اسم اجراکننده‌اش رو فقط توی کپی موقت مانیفست بنویس.
    test_manifest = work / manifest.name
    runner = ('<instrumentation android:name=".PhoneFilesSmokeTest" '
              'android:targetPackage="io.godpouri.companion" />')
    content = manifest.read_text(encoding="utf-8")
    test_manifest.write_text(content.replace("</manifest>", f"  {runner}\n</manifest>"), encoding="utf-8")
    ET.parse(test_manifest)
    return sorted(source.rglob("*.java")), test_manifest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--jdk", type=Path, required=True)
    parser.add_argument("--platform", type=Path, required=True)
    parser.add_argument("--build-tools", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--instrumentation", action="store_true", help="Include the native SAF test in a disposable APK")
    parser.add_argument("--keystore", type=Path, help="Existing PKCS#12 signing key for release builds")
    parser.add_argument("--key-alias", help="Release signing key alias")
    args = parser.parse_args()
    if bool(args.keystore) != bool(args.key_alias) or (args.instrumentation and args.keystore):
        parser.error("Provide the keystore and alias together, and use a disposable key for instrumentation")
    source = Path(__file__).resolve().parent
    sdk = args.build_tools.resolve()
    platform = args.platform.resolve()
    jdk_bin = args.jdk.resolve() / "bin"
    java = jdk_bin / "java.exe"
    javac = jdk_bin / "javac.exe"
    keytool = jdk_bin / "keytool.exe"
    password_name = "GODPOURI_APK_SIGNING_PASSWORD"
    if args.keystore:
        signing_password = os.environ.get(password_name) or getpass.getpass("Android signing key password: ")
        if not signing_password:
            parser.error("A signing key password is required")
    else:
        signing_password = secrets.token_hex(16)
    signing_env = os.environ | {password_name: signing_password}
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    with TemporaryDirectory(prefix="godpouri-android-") as directory:
        work = Path(directory)
        classes = work / "classes"
        classes.mkdir()
        java_sources, manifest = android_sources(source, work, args.instrumentation)
        run(javac, "-encoding", "UTF-8", "--release", "8", "-classpath", platform, "-d", classes, *java_sources)
        run(java, "-cp", sdk / "lib/d8.jar", "com.android.tools.r8.D8", "--release",
            "--min-api", 26, "--lib", platform, "--output", work, *sorted(classes.rglob("*.class")))
        draft = work / "unsigned.apk"
        aligned = work / "aligned.apk"
        run(sdk / "aapt2.exe", "link", "-I", platform, "--manifest", manifest, "-o", draft)
        with ZipFile(draft, "a", compression=ZIP_DEFLATED) as archive:
            archive.write(work / "classes.dex", "classes.dex")
        run(sdk / "zipalign.exe", "-f", 4, draft, aligned)

        # کلید آزمایش با پوشهٔ موقت پاک می‌شه. برای به‌روزرسانی برنامهٔ نصب‌شده، کلید انتشار قبلی لازمه.
        if args.keystore:
            keystore, alias = args.keystore.resolve(strict=True), args.key_alias
        else:
            keystore, alias = work / "godpouri-test.p12", "godpouri-test"
            run(keytool, "-genkeypair", "-keystore", keystore, "-storetype", "PKCS12", "-alias", alias,
                "-keyalg", "RSA", "-keysize", 2048, "-validity", 365, "-dname", "CN=godpouri Test",
                "-storepass:env", password_name, env=signing_env)
        signer = sdk / "lib/apksigner.jar"
        signed = work / "signed.apk"
        run(java, "-jar", signer, "sign", "--ks", keystore, "--ks-key-alias", alias, "--ks-pass", f"env:{password_name}",
            "--v4-signing-enabled", "false", "--out", signed, aligned, env=signing_env)
        run(java, "-jar", signer, "verify", "--verbose", signed)
        run(sdk / "zipalign.exe", "-c", 4, signed)
        shutil.copyfile(signed, output)
    print(f"{output.name}: {output.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
