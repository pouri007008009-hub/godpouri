package io.godpouri.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

final class ConnectionMemory {
    private static final String ALIAS="godpouri-connection-v1";
    private final SharedPreferences prefs;
    ConnectionMemory(Context context) { prefs=context.getSharedPreferences("paired-device",Context.MODE_PRIVATE); }
    boolean exists() { return prefs.contains("payload"); }
    private SecretKey key(boolean create) throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey)store.getKey(ALIAS,null);
        if (!create) throw new java.io.IOException();
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    void save(String site,String bridge,String token) throws Exception {
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,key(true));
        cipher.updateAAD(site.getBytes(StandardCharsets.UTF_8));
        String raw=new JSONObject().put("key",bridge).put("token",token).toString();
        if (!prefs.edit().putString("site",site).putString("iv",Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP))
            .putString("payload",Base64.encodeToString(cipher.doFinal(raw.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP)).commit()) throw new java.io.IOException();
    }
    JSONObject load(String site) throws Exception {
        // آدرس تازه باید کلید خودش رو بگیره. اعتبار ذخیره‌شده فقط برای همون سایت قبلی باز می‌شه.
        if (!site.equals(prefs.getString("site",""))) throw new java.io.IOException();
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(false),new GCMParameterSpec(128,Base64.decode(prefs.getString("iv",""),Base64.NO_WRAP)));
        cipher.updateAAD(site.getBytes(StandardCharsets.UTF_8));
        return new JSONObject(new String(cipher.doFinal(Base64.decode(prefs.getString("payload",""),Base64.NO_WRAP)),StandardCharsets.UTF_8));
    }
    void clear() { prefs.edit().clear().apply(); }
}
