#include <iostream>
#include "helper.h"

int helper(int x) {
    return x * 2;
}

class Calculator {
public:
    int add(int a, int b) {
        return a + b;
    }

    int addAndDouble(int a, int b) {
        int sum = add(a, b);
        return helper(sum);
    }
};

struct Point {
    int x;
    int y;
};
