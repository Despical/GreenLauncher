package dev.greenlauncher.skin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.ProtectionDomain;
import java.util.Base64;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BiFunction;

import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassReader;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassVisitor;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassWriter;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.Label;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.MethodVisitor;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.Opcodes;

/**
 * Offline-mode servers send player profiles without textures, and since 1.20.2 the client no longer
 * looks up the local player's textures itself. This agent makes the session service fall back to the
 * launcher's own textures for the local offline player when a profile carries none. For every other
 * player without textures it returns a marker property; when the skin manager unpacks that marker on
 * its background executor, the agent asks the launcher's loopback server, which resolves the player
 * through the shared Green Launcher skin service. It runs next to authlib-injector and uses the ASM
 * copy bundled in it. The injected code only references java.base types, so it links in any class
 * loader (Fabric, Forge, NeoForge).
 */
public final class SkinAgent implements ClassFileTransformer {
  static final String HOOK_KEY = "greenlauncher.skin.hook";
  static final String UNPACK_KEY = "greenlauncher.skin.unpack";
  private static final String METHOD = "getPackedTextures";
  private static final String DESCRIPTOR = "(Lcom/mojang/authlib/GameProfile;)Lcom/mojang/authlib/properties/Property;";
  private static final String UNPACK = "unpackTextures";
  private static final String UNPACK_DESCRIPTOR = "(Lcom/mojang/authlib/properties/Property;)Lcom/mojang/authlib/minecraft/MinecraftProfileTextures;";
  // Base64 of {"greenlauncher":" (18 bytes, so the encoded prefix is stable). A marker is still a valid,
  // empty textures value for any other code that decodes it.
  static final String MARKER_HEAD = "{\"greenlauncher\":\"";
  static final String MARKER = Base64.getEncoder().encodeToString(MARKER_HEAD.getBytes(StandardCharsets.UTF_8));

  public static void premain(String args, Instrumentation instrumentation) {
    String profile = System.getProperty("greenlauncher.skin.profile");
    String textures = System.getProperty("greenlauncher.skin.textures");
    String lookup = System.getProperty("greenlauncher.skin.lookup");
    if ((profile == null || textures == null) && lookup == null) return;
    try {
      UUID local = profile == null || textures == null ? null : UUID.fromString(profile.replaceFirst("(\\w{8})(\\w{4})(\\w{4})(\\w{4})(\\w{12})", "$1-$2-$3-$4-$5"));
      System.getProperties().put(HOOK_KEY, new Hook(local, local == null ? null : textures, lookup != null));
      System.getProperties().put(UNPACK_KEY, new Unpack(lookup));
      instrumentation.addTransformer(new SkinAgent());
    } catch (Throwable ignored) { /* Never block a launch. */ }
  }

  @Override
  public byte[] transform(ClassLoader loader, String name, Class<?> redefined, ProtectionDomain domain, byte[] bytes) {
    if (!"com/mojang/authlib/yggdrasil/YggdrasilMinecraftSessionService".equals(name)
      && !"com/mojang/authlib/services/MinecraftServicesSessionService".equals(name)) return null;
    try {
      ClassReader reader = new ClassReader(bytes);
      ClassWriter writer = new ClassWriter(reader, 0);
      final boolean[] changed = { false };
      reader.accept(new ClassVisitor(Opcodes.ASM9, writer) {
        @Override
        public MethodVisitor visitMethod(int access, String method, String descriptor, String signature, String[] exceptions) {
          MethodVisitor visitor = super.visitMethod(access, method, descriptor, signature, exceptions);
          if (UNPACK.equals(method) && UNPACK_DESCRIPTOR.equals(descriptor) && (access & (Opcodes.ACC_STATIC | Opcodes.ACC_ABSTRACT)) == 0) {
            changed[0] = true;
            return new MethodVisitor(Opcodes.ASM9, visitor) {
              @Override
              public void visitCode() {
                super.visitCode();
                // Object r = ((BiFunction) System.getProperties().get(UNPACK_KEY)).apply(this, property);
                // if (r != null) return (MinecraftProfileTextures) r;
                Label original = new Label();
                super.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "getProperties", "()Ljava/util/Properties;", false);
                super.visitLdcInsn(UNPACK_KEY);
                super.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/util/Properties", "get", "(Ljava/lang/Object;)Ljava/lang/Object;", false);
                super.visitTypeInsn(Opcodes.CHECKCAST, "java/util/function/BiFunction");
                super.visitVarInsn(Opcodes.ALOAD, 0);
                super.visitVarInsn(Opcodes.ALOAD, 1);
                super.visitMethodInsn(Opcodes.INVOKEINTERFACE, "java/util/function/BiFunction", "apply", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", true);
                super.visitInsn(Opcodes.DUP);
                super.visitJumpInsn(Opcodes.IFNULL, original);
                super.visitTypeInsn(Opcodes.CHECKCAST, "com/mojang/authlib/minecraft/MinecraftProfileTextures");
                super.visitInsn(Opcodes.ARETURN);
                super.visitLabel(original);
                super.visitFrame(Opcodes.F_SAME1, 0, null, 1, new Object[] { "java/lang/Object" });
                super.visitInsn(Opcodes.POP);
              }

              @Override
              public void visitMaxs(int maxStack, int maxLocals) { super.visitMaxs(Math.max(maxStack, 4), maxLocals); }
            };
          }
          if (!METHOD.equals(method) || !DESCRIPTOR.equals(descriptor) || (access & (Opcodes.ACC_STATIC | Opcodes.ACC_ABSTRACT)) != 0) return visitor;
          changed[0] = true;
          return new MethodVisitor(Opcodes.ASM9, visitor) {
            @Override
            public void visitInsn(int opcode) {
              if (opcode == Opcodes.ARETURN) {
                // result -> ((BiFunction) System.getProperties().get(HOOK_KEY)).apply(result, profile)
                super.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "getProperties", "()Ljava/util/Properties;", false);
                super.visitLdcInsn(HOOK_KEY);
                super.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/util/Properties", "get", "(Ljava/lang/Object;)Ljava/lang/Object;", false);
                super.visitTypeInsn(Opcodes.CHECKCAST, "java/util/function/BiFunction");
                super.visitInsn(Opcodes.SWAP);
                super.visitVarInsn(Opcodes.ALOAD, 1);
                super.visitMethodInsn(Opcodes.INVOKEINTERFACE, "java/util/function/BiFunction", "apply", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", true);
                super.visitTypeInsn(Opcodes.CHECKCAST, "com/mojang/authlib/properties/Property");
              }
              super.visitInsn(opcode);
            }

            @Override
            public void visitMaxs(int maxStack, int maxLocals) { super.visitMaxs(maxStack + 2, maxLocals); }
          };
        }
      }, 0);
      return changed[0] ? writer.toByteArray() : null;
    } catch (Throwable ignored) {
      return null;
    }
  }

  /**
   * Returns the packed textures unchanged. When there are none it returns the launcher's textures for the
   * local player, or a marker naming any other player so that {@link Unpack} can look it up later.
   */
  static final class Hook implements BiFunction<Object, Object, Object> {
    private final UUID profile;
    private final String textures;
    private final boolean lookup;

    Hook(UUID profile, String textures, boolean lookup) {
      this.profile = profile;
      this.textures = textures;
      this.lookup = lookup;
    }

    @Override
    public Object apply(Object packed, Object gameProfile) {
      if (packed != null || gameProfile == null) return packed;
      try {
        Object id = call(gameProfile, "id", "getId");
        String value;
        if (profile != null && profile.equals(id)) value = textures;
        else {
          Object name = call(gameProfile, "name", "getName");
          if (!lookup || !(id instanceof UUID) || !(name instanceof String) || !((String) name).matches("[A-Za-z0-9_]{1,16}")) return null;
          String key = name + "/" + id.toString().replace("-", "");
          value = Base64.getEncoder().encodeToString((MARKER_HEAD + key + "\",\"textures\":{}}").getBytes(StandardCharsets.UTF_8));
        }
        Class<?> property = Class.forName("com.mojang.authlib.properties.Property", false, gameProfile.getClass().getClassLoader());
        return property.getConstructor(String.class, String.class).newInstance("textures", value);
      } catch (Throwable ignored) {
        return null;
      }
    }
  }

  /**
   * Resolves marker properties inside unpackTextures, which the skin manager runs on a background executor.
   * Returns null for every other property, so the original method runs unchanged. Textures resolved from the
   * launcher are reported as signed: the client otherwise hides unsigned skins of other players, and these
   * only ever point at the launcher's loopback server.
   */
  static final class Unpack implements BiFunction<Object, Object, Object> {
    private static final long FOUND_TTL = 10 * 60_000L, MISSING_TTL = 60_000L;
    private final String root;
    private final Map<String, Object[]> cache = new ConcurrentHashMap<>();

    Unpack(String root) { this.root = root; }

    @Override
    public Object apply(Object service, Object property) {
      if (service == null || property == null) return null;
      try {
        Object raw = call(property, "value", "getValue");
        if (!(raw instanceof String) || !((String) raw).startsWith(MARKER)) return null;
        String json = new String(Base64.getDecoder().decode((String) raw), StandardCharsets.UTF_8);
        int end = json.indexOf('"', MARKER_HEAD.length());
        if (end < 0) return null;
        String textures = root == null ? null : fetch(json.substring(MARKER_HEAD.length(), end));
        Class<?> type = property.getClass();
        Object real = type.getConstructor(String.class, String.class).newInstance("textures", textures != null ? textures : Base64.getEncoder().encodeToString("{\"textures\":{}}".getBytes(StandardCharsets.UTF_8)));
        Object result = find(service.getClass(), UNPACK, type).invoke(service, real);
        return textures == null ? result : signed(result);
      } catch (Throwable ignored) {
        return null;
      }
    }

    private String fetch(String key) {
      long now = System.currentTimeMillis();
      Object[] hit = cache.get(key);
      if (hit != null && (Long) hit[0] > now) return (String) hit[1];
      String value = null;
      try {
        int slash = key.indexOf('/');
        URL url = new URL(root + "/greenlauncher/textures/" + URLEncoder.encode(key.substring(0, slash), "UTF-8") + "/" + key.substring(slash + 1));
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(2000);
        connection.setReadTimeout(6000);
        if (connection.getResponseCode() == 200) {
          try (InputStream input = connection.getInputStream()) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int read; (read = input.read(buffer)) > 0 && output.size() < 65536;) output.write(buffer, 0, read);
            value = output.toString("UTF-8").trim();
            if (value.isEmpty()) value = null;
          }
        }
        connection.disconnect();
      } catch (Throwable ignored) { /* Treated as no textures for a short while. */ }
      cache.put(key, new Object[] { now + (value != null ? FOUND_TTL : MISSING_TTL), value });
      return value;
    }

    // Rebuilds MinecraftProfileTextures(skin, cape, elytra, signatureState) with SignatureState.SIGNED.
    private static Object signed(Object textures) {
      try {
        for (Constructor<?> constructor : textures.getClass().getConstructors()) {
          Class<?>[] types = constructor.getParameterTypes();
          if (types.length != 4 || !types[3].isEnum()) continue;
          Object state = null;
          for (Object constant : types[3].getEnumConstants()) if ("SIGNED".equals(((Enum<?>) constant).name())) state = constant;
          if (state == null) return textures;
          return constructor.newInstance(call(textures, "skin", null), call(textures, "cape", null), call(textures, "elytra", null), state);
        }
      } catch (Throwable ignored) { /* Keep the original result. */ }
      return textures;
    }
  }

  private static Method find(Class<?> type, String name, Class<?> parameter) throws NoSuchMethodException {
    for (Class<?> current = type; current != null; current = current.getSuperclass()) {
      for (Method method : current.getMethods()) {
        if (name.equals(method.getName()) && method.getParameterCount() == 1 && method.getParameterTypes()[0].isAssignableFrom(parameter)) return method;
      }
    }
    throw new NoSuchMethodException(name);
  }

  private static Object call(Object target, String name, String fallback) throws Exception {
    Method method;
    try { method = target.getClass().getMethod(name); } catch (NoSuchMethodException old) {
      if (fallback == null) throw old;
      method = target.getClass().getMethod(fallback);
    }
    return method.invoke(target);
  }
}
