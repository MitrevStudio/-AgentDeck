package com.mitrevstudio.agentdeck.voice.link

import java.math.BigInteger
import org.bouncycastle.math.ec.rfc7748.X25519Field as F

/*
 * The ristretto255 group (RFC 9496), as much of it as the pairing proof needs: decode, encode, the map from 64 uniform
 * bytes, addition and multiplication by a scalar. BouncyCastle has no public ristretto255, but its field arithmetic
 * modulo 2^255-19 (X25519Field, constant time) is public, so only the group law and the RFC's formulas are here.
 *
 * Timing: the field operations, selections, exponentiations and the scalar multiplication run the same instructions
 * and touch the same memory whatever the secret (the code, the scalar). What the JVM's compiler makes of it cannot be
 * promised; each exchange uses a new random scalar, so there is nothing to average over either. Whether decoding
 * failed is not secret: what is decoded came over the wire.
 */

/** An element of the field modulo p = 2^255-19. Immutable; always carried, so any two may be multiplied. */
private class Fe(private val limbs: IntArray) {
    operator fun plus(o: Fe) = make { F.add(limbs, o.limbs, it); F.carry(it) }
    operator fun minus(o: Fe) = make { F.sub(limbs, o.limbs, it); F.carry(it) }
    operator fun times(o: Fe) = make { F.mul(limbs, o.limbs, it) }
    operator fun unaryMinus() = ZERO - this
    fun squared(times: Int = 1) = make { F.sqr(limbs, times, it) }

    /** The canonical 32 bytes, little-endian. */
    fun toBytes(): ByteArray {
        val reduced = F.create()
        F.mul(limbs, ONE.limbs, reduced)
        F.normalize(reduced)
        return ByteArray(32).also { F.encode(reduced, it) }
    }

    /** 1 when "negative" as the RFC says (the canonical form is odd), else 0. */
    fun sign(): Int = toBytes()[0].toInt() and 1

    /** 1 when zero, else 0. */
    fun isZero(): Int = (toBytes().fold(0) { acc, b -> acc or (b.toInt() and 255) } - 1) ushr 31

    infix fun eq(o: Fe): Int = (this - o).isZero()

    fun negatedIf(bit: Int) = select(bit, -this, this)
    fun abs() = negatedIf(sign())

    /** this^((p-5)/8) = this^(2^252-3), by the usual addition chain. */
    fun powP58(): Fe {
        val z2 = squared()
        val z9 = z2.squared(2) * this
        val z11 = z9 * z2
        val z5 = z11.squared() * z9 // z^(2^5-1), and so on below
        val z10 = z5.squared(5) * z5
        val z20 = z10.squared(10) * z10
        val z40 = z20.squared(20) * z20
        val z50 = z40.squared(10) * z10
        val z100 = z50.squared(50) * z50
        val z200 = z100.squared(100) * z100
        val z250 = z200.squared(50) * z50
        return z250.squared(2) * this
    }

    companion object {
        val ZERO = Fe(F.create())
        val ONE = Fe(F.create().also(F::one))

        private inline fun make(block: (IntArray) -> Unit) = Fe(F.create().also(block))

        /** The 255-bit little-endian number, the top bit ignored, modulo p. */
        fun fromBytes(bytes: ByteArray): Fe {
            val masked = bytes.copyOf(32)
            masked[31] = (masked[31].toInt() and 0x7f).toByte()
            return make { F.decode(masked, it) }
        }

        fun of(decimal: String): Fe {
            val big = BigInteger(decimal).toByteArray()
            return fromBytes(ByteArray(32) { i -> big.getOrElse(big.size - 1 - i) { 0 } })
        }

        /** a when bit is 1, b when it is 0; without a branch. */
        fun select(bit: Int, a: Fe, b: Fe): Fe {
            val mask = -bit
            return Fe(IntArray(F.SIZE) { b.limbs[it] xor ((a.limbs[it] xor b.limbs[it]) and mask) })
        }
    }
}

private val D = Fe.of("37095705934669439343138083508754565189542113879843219016388785533085940283555")
private val D2 = D + D
private val SQRT_M1 = Fe.of("19681161376707505956807079304988542015446066515923890162744021073123829784752")
private val SQRT_AD_MINUS_ONE = Fe.of("25063068953384623474111414158702152701244531502492656460079210482610430750235")
private val INVSQRT_A_MINUS_D = Fe.of("54469307008909316920995813868745141605393597292927456921205312896311721017578")
private val ONE_MINUS_D_SQ = Fe.of("1159843021668779879193775521855586647937357759715417654439879720876111806838")
private val D_MINUS_ONE_SQ = Fe.of("40440834346308536858101042469323190826248399146238708352240133220865137265952")

/** RFC 9496 4.2: whether u/v is a square (1 or 0), and sqrt(u/v) or else sqrt(i*u/v), the nonnegative root. */
private fun sqrtRatio(u: Fe, v: Fe): Pair<Int, Fe> {
    val v3 = v.squared() * v
    val r = u * v3 * (u * v3.squared() * v).powP58()
    val check = v * r.squared()
    val correct = check eq u
    val flipped = check eq -u
    val flippedI = check eq -(u * SQRT_M1)
    return (correct or flipped) to Fe.select(flipped or flippedI, SQRT_M1 * r, r).abs()
}

/** An element of the group, kept as a point of edwards25519 in extended coordinates (x = X/Z, y = Y/Z, xy = T/Z). */
internal class RistrettoPoint private constructor(
    private val x: Fe,
    private val y: Fe,
    private val z: Fe,
    private val t: Fe,
) {
    /** The complete addition law of edwards25519 (add-2008-hwcd-3): right for every pair, doubling included. */
    operator fun plus(o: RistrettoPoint): RistrettoPoint {
        val a = (y - x) * (o.y - o.x)
        val b = (y + x) * (o.y + o.x)
        val c = t * D2 * o.t
        val d = z * o.z
        return completed(b - a, d + d - c, d + d + c, b + a)
    }

    private fun doubled(): RistrettoPoint {
        val a = x.squared()
        val b = y.squared()
        val c = z.squared()
        val h = a + b
        return completed(h - (x + y).squared(), c + c + a - b, a - b, h)
    }

    /** This point times [scalar] (32 bytes, little-endian): four bits at a time, every table entry read each time. */
    operator fun times(scalar: ByteArray): RistrettoPoint {
        require(scalar.size == 32) { "a scalar is 32 bytes" }
        val table = ArrayList<RistrettoPoint>(16).apply {
            add(IDENTITY)
            repeat(15) { add(last() + this@RistrettoPoint) }
        }
        var acc = IDENTITY
        for (i in 63 downTo 0) {
            repeat(4) { acc = acc.doubled() }
            val digit = (scalar[i / 2].toInt() ushr (4 * (i % 2))) and 15
            var picked = IDENTITY
            for (j in 1..15) picked = select((((j xor digit) - 1) ushr 31), table[j], picked)
            acc += picked
        }
        return acc
    }

    /** RFC 9496 4.3.2. */
    fun toBytes(): ByteArray {
        val u1 = (z + y) * (z - y)
        val u2 = x * y
        val (_, inverseRoot) = sqrtRatio(Fe.ONE, u1 * u2.squared())
        val den1 = inverseRoot * u1
        val den2 = inverseRoot * u2
        val zInverse = den1 * den2 * t
        val rotate = (t * zInverse).sign()
        val rx = Fe.select(rotate, y * SQRT_M1, x)
        val ry = Fe.select(rotate, x * SQRT_M1, y)
        val denInverse = Fe.select(rotate, den1 * INVSQRT_A_MINUS_D, den2)
        return (denInverse * (z - ry.negatedIf((rx * zInverse).sign()))).abs().toBytes()
    }

    companion object {
        val IDENTITY = RistrettoPoint(Fe.ZERO, Fe.ONE, Fe.ONE, Fe.ZERO)

        private fun completed(e: Fe, f: Fe, g: Fe, h: Fe) = RistrettoPoint(e * f, g * h, f * g, e * h)

        private fun select(bit: Int, a: RistrettoPoint, b: RistrettoPoint) = RistrettoPoint(
            Fe.select(bit, a.x, b.x), Fe.select(bit, a.y, b.y), Fe.select(bit, a.z, b.z), Fe.select(bit, a.t, b.t),
        )

        /** RFC 9496 4.3.1: the element these 32 bytes encode, or null when they are not the encoding of one. */
        fun fromBytes(bytes: ByteArray): RistrettoPoint? {
            if (bytes.size != 32) return null
            val s = Fe.fromBytes(bytes)
            if (!s.toBytes().contentEquals(bytes) || s.sign() == 1) return null // not canonical, or negative
            val ss = s.squared()
            val u1 = Fe.ONE - ss
            val u2 = Fe.ONE + ss
            val u2Squared = u2.squared()
            val v = -(D * u1.squared()) - u2Squared
            val (wasSquare, inverseRoot) = sqrtRatio(Fe.ONE, v * u2Squared)
            val denX = inverseRoot * u2
            val denY = inverseRoot * denX * v
            val x = ((s + s) * denX).abs()
            val y = u1 * denY
            val t = x * y
            if (wasSquare == 0 || t.sign() == 1 || y.isZero() == 1) return null
            return RistrettoPoint(x, y, Fe.ONE, t)
        }

        /** RFC 9496 4.3.4: an element from 64 uniformly random bytes (a hash), of unknown discrete logarithm. */
        fun fromUniformBytes(bytes: ByteArray): RistrettoPoint {
            require(bytes.size == 64) { "64 bytes" }
            return elligator(bytes.copyOfRange(0, 32)) + elligator(bytes.copyOfRange(32, 64))
        }

        private fun elligator(bytes: ByteArray): RistrettoPoint {
            val t = Fe.fromBytes(bytes)
            val r = SQRT_M1 * t.squared()
            val u = (r + Fe.ONE) * ONE_MINUS_D_SQ
            val v = (-Fe.ONE - r * D) * (r + D)
            val (wasSquare, root) = sqrtRatio(u, v)
            val s = Fe.select(wasSquare, root, -(root * t).abs())
            val c = Fe.select(wasSquare, -Fe.ONE, r)
            val n = c * (r - Fe.ONE) * D_MINUS_ONE_SQ - v
            val ss = s.squared()
            return completed((s + s) * v, Fe.ONE + ss, n * SQRT_AD_MINUS_ONE, Fe.ONE - ss)
        }

        /**
         * A random nonzero scalar below 2^252, little-endian. The group's order is 2^252 + 2^124.x, so this is as good
         * as uniform below it (the difference is about 2^-127) without reducing a secret with BigInteger.
         */
        fun randomScalar(): ByteArray {
            while (true) {
                val scalar = randomBytes(32)
                scalar[31] = (scalar[31].toInt() and 0x0f).toByte()
                if (scalar.any { it != 0.toByte() }) return scalar
            }
        }
    }
}
