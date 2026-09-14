package com.example

import com.example.util.Helper

fun helper(x: Int): Int {
    return x * 2
}

class Calculator {
    fun add(a: Int, b: Int): Int {
        return a + b
    }

    fun addAndDouble(a: Int, b: Int): Int {
        val sum = add(a, b)
        return helper(sum)
    }
}

interface Shape {
    fun area(): Double
}

object Utils {
    fun ping() {}
}
