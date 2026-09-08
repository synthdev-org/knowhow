using System;
using Example.Util;

namespace Example {
    public class Calculator {
        public int Add(int a, int b) {
            return a + b;
        }

        public int AddAndDouble(int a, int b) {
            int sum = Add(a, b);
            return Helper.DoubleIt(sum);
        }
    }

    public interface IShape {
        double Area();
    }
}
