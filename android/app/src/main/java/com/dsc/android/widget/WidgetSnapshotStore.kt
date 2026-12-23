package com.dsc.android.widget

import android.content.Context
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * 组件的原子快照文件。
 *
 * 组件刷新失败时不能把旧读数擦掉：先读到内存、合并、再整文件替换。文件位于
 * App 私有目录，不参与备份，也不包含访问密钥。
 */
class WidgetSnapshotStore(context: Context) {
  private val file = File(context.applicationContext.filesDir, "widget-snapshot.json")
  // The host, worker and configuration activity each construct their own store.
  // They share a file, so the lock and identity fence must be shared as well.
  private companion object {
    val lock = Mutex()
    val epoch = AtomicLong()
    var cleared = 0L // protected by lock
  }

  fun generation(): Long = epoch.get()
  fun invalidate(): Long = epoch.incrementAndGet()

  private val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
  }

  private fun readFile(): WidgetSnapshot? {
    if (!file.isFile || cleared != generation()) return null
    return runCatching {
      json.decodeFromString<WidgetSnapshot>(file.readText(Charsets.UTF_8))
        .takeIf { it.version == 1 && cleared == generation() }
    }.getOrNull()
  }

  suspend fun read(): WidgetSnapshot? = withContext(Dispatchers.IO) {
    lock.withLock { readFile() }
  }

  suspend fun write(snapshot: WidgetSnapshot, expected: Long = generation()): Boolean =
    update(expected) { snapshot }

  suspend fun update(expected: Long = generation(), transform: (WidgetSnapshot) -> WidgetSnapshot): Boolean =
    withContext(Dispatchers.IO) {
      lock.withLock {
        if (expected != generation() || cleared != expected) return@withLock false
        val next = transform(readFile() ?: WidgetSnapshot())
        file.parentFile?.mkdirs()
        val temporary = File(file.parentFile, "${file.name}.tmp")
        try {
          temporary.writeText(json.encodeToString(next), Charsets.UTF_8)
          if (expected != generation()) return@withLock false
          if (!temporary.renameTo(file)) temporary.copyTo(file, overwrite = true)
          expected == generation()
        } finally {
          temporary.delete()
        }
      }
    }

  suspend fun clear(expected: Long = invalidate()) = withContext(NonCancellable + Dispatchers.IO) {
    lock.withLock {
      if (expected == generation()) {
        val deleted = !file.exists() || file.delete()
        File(file.parentFile, "${file.name}.tmp").delete()
        if (deleted) cleared = expected
      }
    }
  }
}
