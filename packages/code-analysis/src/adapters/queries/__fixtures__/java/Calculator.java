package com.example;

import java.util.List;

public class Calculator {
    public int add(int a, int b) {
        return a + b;
    }

    public int addAndDouble(int a, int b) {
        int sum = add(a, b);
        return Helper.doubleIt(sum);
    }
}

interface Shape {
    double area();
}
