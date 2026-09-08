require 'json'

module Payments
  class Calculator
    def add(a, b)
      a + b
    end

    def add_and_double(a, b)
      sum = add(a, b)
      helper(sum)
    end
  end
end

def helper(x)
  x * 2
end
