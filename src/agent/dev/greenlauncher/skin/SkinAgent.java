package dev.greenlauncher.skin;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Method;
import java.security.ProtectionDomain;
import java.util.UUID;
import java.util.function.BiFunction;

import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassReader;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassVisitor;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.ClassWriter;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.MethodVisitor;
import moe.yushi.authlibinjector.internal.org.objectweb.asm.Opcodes;

/**
 * Offline-mode servers send player profiles without textures, and since 1.20.2 the client no longer
 * looks up the local player's textures itself. This agent makes the session service fall back to the
 * launcher's own textures for the local offline player when a profile carries none. It runs next to
 * authlib-injector and uses the ASM copy bundled in it. The injected code only references java.base
 * types, so it links in any class loader (Fabric, Forge, NeoForge).
 */
public final class SkinAgent implements ClassFileTransformer {
  static final String HOOK_KEY = "greenlauncher.skin.hook";
  private static final String METHOD = "getPackedTextures";
  private static final String DESCRIPTOR = "(Lcom/mojang/authlib/GameProfile;)Lcom/mojang/authlib/properties/Property;";

  public static void premain(String args, Instrumentation instrumentation) {
    String profile = System.getProperty("greenlauncher.skin.profile");
    String textures = System.getProperty("greenlauncher.skin.textures");
    if (profile == null || textures == null) return;
    try {
      System.getProperties().put(HOOK_KEY, new Hook(UUID.fromString(profile.replaceFirst("(\\w{8})(\\w{4})(\\w{4})(\\w{4})(\\w{12})", "$1-$2-$3-$4-$5")), textures));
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

  /** Returns the packed textures unchanged, or the launcher's textures for the local player when there are none. */
  static final class Hook implements BiFunction<Object, Object, Object> {
    private final UUID profile;
    private final String textures;

    Hook(UUID profile, String textures) {
      this.profile = profile;
      this.textures = textures;
    }

    @Override
    public Object apply(Object packed, Object gameProfile) {
      if (packed != null || gameProfile == null) return packed;
      try {
        if (!profile.equals(id(gameProfile))) return null;
        Class<?> property = Class.forName("com.mojang.authlib.properties.Property", false, gameProfile.getClass().getClassLoader());
        return property.getConstructor(String.class, String.class).newInstance("textures", textures);
      } catch (Throwable ignored) {
        return null;
      }
    }

    private static Object id(Object gameProfile) throws Exception {
      Method method;
      try { method = gameProfile.getClass().getMethod("id"); } catch (NoSuchMethodException old) { method = gameProfile.getClass().getMethod("getId"); }
      return method.invoke(gameProfile);
    }
  }
}
