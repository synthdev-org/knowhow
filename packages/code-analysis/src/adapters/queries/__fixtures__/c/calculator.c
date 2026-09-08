#include <stdio.h>
#include "helper.h"

int helper(int x) {
    return x * 2;
}

int calculate(int a, int b) {
    int sum = a + b;
    return helper(sum);
}

struct Point {
    int x;
    int y;
};
